import dotenv from "dotenv";
import express from "express";
import mongoose from "mongoose";
import cors from "cors";

dotenv.config();

import { HoldingsModel } from "./model/HoldingsModel.js";
import { OrdersModel } from "./model/OrdersModel.js";
import User, { DEFAULT_STARTING_BALANCE, getUserBalance } from "./model/UserModel.js";

import cookieParser from "cookie-parser";
import authRoutes from "./routes/authRoutes.js";

import { verifyUser } from "./middlewares/authMiddleware.js";
import {
  buyOrderSchema,
  sellOrderSchema,
  idempotencyKeySchema,
  symbolParamSchema,
  objectIdParamSchema,
} from "./utils/validation.js";
import {
  InsufficientBalanceError,
  HoldingNotFoundError,
  InsufficientHoldingsError,
} from "./utils/tradeErrors.js";
import { calculateTotalCost, calculateWeightedAverage } from "./utils/tradeMath.js";
import { calculatePortfolioTotals, calculateTotalAccountValue } from "./utils/portfolioMath.js";
import { priceFeed, isKnownSymbol, exceedsSlippage, getTick, TICK_MS } from "./utils/marketPrice.js";
import { calculateAllocation, calculatePerformance } from "./utils/portfolioAnalytics.js";
import { createUserRateLimiter } from "./utils/userRateLimiter.js";
import { buildPriceSnapshot } from "./utils/priceSimulator.js";
import { CACHE_NAMESPACES, readThrough, invalidateUserCache } from "./utils/cache.js";
import { requireDatabase } from "./utils/db.js";

const app = express();

// The API runs behind Vercel's proxy. Trusting exactly one proxy hop makes
// req.ip the real client IP (from X-Forwarded-For) instead of the proxy's -
// without it, the auth rate limiter would put every user in one bucket.
app.set("trust proxy", 1);

// Body parsing - MUST be before CORS in some cases
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Shared with the Socket.IO CORS config in realtime.js - same dashboard
// origins allowed on both the HTTP API and the socket connection.
export const corsOrigins = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:5175",
  "https://alpha-trade-6k67.vercel.app",
  "https://alpha-trade-hbht.vercel.app"
];

// CORS with proper configuration
app.use(cors({
  origin: corsOrigins,
  methods: ["GET", "POST", "PUT", "DELETE"],
  credentials: true
}));

// Every request waits for the shared MongoDB connection (instant once
// connected). If it can't connect, the request gets a fast 503 with the
// real error logged, instead of hanging in Mongoose's 10 s buffer. Placed
// after CORS so the 503 still carries CORS headers. This is in app.js, not
// api/index.js, because Vercel serves the Express app exported by index.js.
app.use(requireDatabase());

app.use(cookieParser());

// Per-user limits on authenticated routes (keyed by user id, after
// verifyUser). Generous for a human, tight for a script: placing orders is
// a write + transaction; the analytics routes scan the order history.
const orderRateLimiter = createUserRateLimiter({ prefix: "orders:", limit: 30 });
const analyticsRateLimiter = createUserRateLimiter({ prefix: "analytics:", limit: 60 });

// --- Read paths (cached) -------------------------------------------------

// Holdings and order history only change when THIS user trades, so they're
// read through the Redis cache and invalidated after every committed trade.
// .lean() returns plain objects - the same shape whether they come from
// MongoDB or from the cache's JSON.
const getUserHoldings = (userId) =>
  readThrough(CACHE_NAMESPACES.HOLDINGS, userId.toString(), () =>
    HoldingsModel.find({ user: userId }).lean()
  );

const getUserOrders = (userId) =>
  readThrough(CACHE_NAMESPACES.ORDERS, userId.toString(), () =>
    // Explicit sort so "most recent transaction first" is deterministic -
    // MongoDB doesn't guarantee find() returns insertion order. Served by
    // the { user: 1, createdAt: -1 } index.
    OrdersModel.find({ user: userId }).sort({ createdAt: -1 }).lean()
  );

// Value every holding at the LIVE market price. The stored `price` is just
// the last execution price; without this, current value and P&L froze at
// whatever the user last paid. A holding in a symbol the market no longer
// lists keeps its last known price.
const withLivePrices = (holdings, at = Date.now()) =>
  holdings.map((holding) =>
    isKnownSymbol(holding.name)
      ? { ...holding, price: priceFeed.getPrice(holding.name, at) }
      : holding
  );

// Public: the current simulated price of every symbol. This is the
// dashboard's polling fallback when the Socket.IO stream isn't available
// (e.g. on Vercel serverless, which can't hold WebSocket connections).
app.get("/prices", (req, res) => {
  res.json({ success: true, ...buildPriceSnapshot() });
});

app.get("/dashboardSummary", verifyUser, async (req, res) => {
  try {
    const holdings = withLivePrices(await getUserHoldings(req.user._id));

    const { totalInvested, totalCurrentValue, totalProfitLoss, totalProfitLossPercent } =
      calculatePortfolioTotals(holdings);

    const availableMargin = getUserBalance(req.user);
    const totalAccountValue = calculateTotalAccountValue(availableMargin, totalCurrentValue);

    res.json({
      success: true,
      totalHoldings: holdings.length,
      investment: totalInvested,
      currentValue: totalCurrentValue,
      profitLoss: totalProfitLoss,
      profitLossPercent: totalProfitLossPercent,
      availableMargin,
      marginsUsed: 0,
      openingBalance: DEFAULT_STARTING_BALANCE,
      totalAccountValue,
    });
  } catch (error) {
    console.error("Dashboard summary failed:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch dashboard summary",
    });
  }
});

app.get("/allHoldings", verifyUser, async (req, res) => {
  res.json(withLivePrices(await getUserHoldings(req.user._id)));
});

app.get("/allOrders", verifyUser, async (req, res) => {
  res.json(await getUserOrders(req.user._id));
});

// Public: one symbol's current price (same engine and tick as /prices and
// trade execution). Not rate-limited: it's a pure in-memory computation,
// cheaper than the MongoDB round trip a shared limiter would add.
app.get("/prices/:symbol", (req, res) => {
  const parsed = symbolParamSchema.safeParse(req.params.symbol);
  if (!parsed.success) {
    return res.status(400).json({ success: false, message: parsed.error.issues[0].message });
  }

  const symbol = parsed.data;
  if (!isKnownSymbol(symbol)) {
    return res.status(404).json({ success: false, message: "Unknown stock symbol" });
  }

  const at = Date.now();
  res.json({
    success: true,
    symbol,
    price: priceFeed.getPrice(symbol, at),
    tick: getTick(at),
    tickMs: TICK_MS,
    asOf: new Date(at).toISOString(),
  });
});

// One order (e.g. a receipt for a just-placed trade). Authorisation is in
// the query itself: { _id, user } means another user's order is simply not
// found - a 404, the same answer as a non-existent id, so the endpoint
// can't be used to probe which order ids exist.
app.get("/orders/:id", verifyUser, analyticsRateLimiter, async (req, res) => {
  const parsed = objectIdParamSchema.safeParse(req.params.id);
  if (!parsed.success) {
    return res.status(400).json({ success: false, message: parsed.error.issues[0].message });
  }

  try {
    const order = await OrdersModel.findOne({ _id: parsed.data, user: req.user._id }).lean();
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    res.json({ success: true, order });
  } catch (error) {
    console.error("Order lookup failed:", error);
    res.status(500).json({ success: false, message: "Failed to fetch order" });
  }
});

// How the account is split across stocks and cash, at live prices.
app.get("/portfolio/allocation", verifyUser, analyticsRateLimiter, async (req, res) => {
  try {
    const holdings = withLivePrices(await getUserHoldings(req.user._id));
    res.json({ success: true, ...calculateAllocation(holdings, getUserBalance(req.user)) });
  } catch (error) {
    console.error("Portfolio allocation failed:", error);
    res.status(500).json({ success: false, message: "Failed to fetch portfolio allocation" });
  }
});

// Total return vs the opening balance, split into realised P&L (replayed
// from the order history) and unrealised P&L (open holdings at live
// prices), overall and per symbol. Reuses the cached holdings and orders.
app.get("/portfolio/performance", verifyUser, analyticsRateLimiter, async (req, res) => {
  try {
    const [holdings, orders] = await Promise.all([
      getUserHoldings(req.user._id),
      getUserOrders(req.user._id),
    ]);

    res.json({
      success: true,
      ...calculatePerformance({
        orders,
        holdings: withLivePrices(holdings),
        cash: getUserBalance(req.user),
        openingBalance: DEFAULT_STARTING_BALANCE,
      }),
    });
  } catch (error) {
    console.error("Portfolio performance failed:", error);
    res.status(500).json({ success: false, message: "Failed to fetch portfolio performance" });
  }
});

// --- Order execution -----------------------------------------------------

// Shared request parsing for buy and sell. Returns either { error } (a 400
// message) or the validated order.
const parseOrderRequest = (req, schema) => {
  const validation = schema.safeParse(req.body);
  if (!validation.success) {
    return { error: validation.error.issues[0].message };
  }

  const rawKey = req.get("Idempotency-Key");
  let idempotencyKey;
  if (rawKey !== undefined) {
    const keyValidation = idempotencyKeySchema.safeParse(rawKey);
    if (!keyValidation.success) {
      return { error: keyValidation.error.issues[0].message };
    }
    idempotencyKey = keyValidation.data;
  }

  const { name, qty, price: expectedPrice } = validation.data;
  return { name, qty, expectedPrice, idempotencyKey };
};

class IdempotencyKeyReuseError extends Error {
  constructor() {
    super("This Idempotency-Key was already used for a different order");
    this.name = "IdempotencyKeyReuseError";
  }
}

// If an order with this key already committed, return what the original
// request returned instead of trading again. Reusing a key for a DIFFERENT
// order is a client bug and is rejected.
const findIdempotentReplay = async (userId, idempotencyKey, { name, qty, mode }) => {
  if (!idempotencyKey) {
    return null;
  }

  const existing = await OrdersModel.findOne({ user: userId, idempotencyKey }).lean();
  if (!existing) {
    return null;
  }

  if (existing.name !== name || existing.qty !== qty || existing.mode !== mode) {
    throw new IdempotencyKeyReuseError();
  }

  return {
    success: true,
    message: mode === "BUY" ? "Order saved!" : "Sell order saved",
    balance: existing.balanceAfter,
    price: existing.price,
    qty: existing.qty,
    idempotentReplay: true,
  };
};

const isIdempotencyConflict = (error) =>
  error?.code === 11000 && Boolean(error.keyPattern?.idempotencyKey);

// Legacy users saved before the `balance` field existed need it backfilled
// before the atomic balance filters below can match them - a schema default
// only applies in memory, never to the stored document.
const backfillLegacyBalance = (userId) =>
  User.updateOne(
    { _id: userId, balance: { $exists: false } },
    { $set: { balance: DEFAULT_STARTING_BALANCE } }
  );

// Atomic balance change, rounded to 2 decimal places INSIDE the database
// (update pipeline + $round), so repeated trades can't accumulate
// floating-point drift. `filter` carries the conditional part (e.g.
// "balance >= cost"), making check-and-update a single operation.
const applyBalanceChange = (filter, delta, session) =>
  User.findOneAndUpdate(
    filter,
    [{ $set: { balance: { $round: [{ $add: ["$balance", delta] }, 2] } } }],
    { returnDocument: "after", session, updatePipeline: true }
  );

const slippageResponse = (res, expectedPrice, executionPrice) =>
  res.status(409).json({
    success: false,
    message: `Price moved from ₹${expectedPrice} to ₹${executionPrice}. Review the new price and try again.`,
    price: executionPrice,
  });

app.post("/newOrder", verifyUser, orderRateLimiter, async (req, res) => {
  const order = parseOrderRequest(req, buyOrderSchema);
  if (order.error) {
    return res.status(400).json({ success: false, message: order.error });
  }

  const { name, qty, expectedPrice, idempotencyKey } = order;
  const userId = req.user._id;

  let session;
  let updatedBalance;
  let executionPrice;

  try {
    const replay = await findIdempotentReplay(userId, idempotencyKey, { name, qty, mode: "BUY" });
    if (replay) {
      return res.json(replay);
    }

    // The server decides the price. The client's `price` is only what the
    // user saw - if the market has since moved more than the slippage
    // tolerance, refuse rather than fill at a price they didn't agree to.
    executionPrice = priceFeed.getPrice(name);
    if (expectedPrice !== undefined && exceedsSlippage(expectedPrice, executionPrice)) {
      return slippageResponse(res, expectedPrice, executionPrice);
    }

    const totalCost = calculateTotalCost(qty, executionPrice);

    await backfillLegacyBalance(userId);

    session = await mongoose.startSession();

    // Everything below commits together or not at all. withTransaction
    // also RETRIES the whole callback on transient errors such as write
    // conflicts - which is exactly what concurrent trades by the same user
    // produce - so each attempt must recompute from scratch.
    await session.withTransaction(async () => {
      // Atomic conditional decrement: this single query both checks and
      // deducts balance, so it stays correct under concurrent buy requests
      // without needing a separate read-then-write step.
      const updatedUser = await applyBalanceChange(
        { _id: userId, balance: { $gte: totalCost } },
        -totalCost,
        session
      );

      if (!updatedUser) {
        throw new InsufficientBalanceError();
      }

      updatedBalance = updatedUser.balance;

      // Get-or-create the holding atomically (upsert). Concurrent buys by
      // the same user are already serialized by the balance write above
      // (they conflict on the user document and withTransaction retries
      // the loser); the unique { user, name } index is a second guard.
      const holding = await HoldingsModel.findOneAndUpdate(
        { user: userId, name },
        { $setOnInsert: { qty: 0, avg: 0, price: executionPrice, net: 0, day: 0 } },
        { upsert: true, returnDocument: "after", session }
      );

      const { totalQty, avg } = calculateWeightedAverage(
        holding.qty,
        holding.avg,
        qty,
        executionPrice
      );

      holding.qty = totalQty;
      holding.avg = avg;
      holding.price = executionPrice;
      await holding.save({ session });

      await new OrdersModel({
        name,
        qty,
        price: executionPrice,
        mode: "BUY",
        user: userId,
        idempotencyKey,
        balanceAfter: updatedBalance,
      }).save({ session });
    });

    // Transaction has committed at this point - invalidate only now, and
    // never before, so a failed/rolled-back buy can't wipe still-valid
    // cached data. invalidateUserCache never throws, so a Redis problem
    // here can't turn this successful buy into a failed response.
    await invalidateUserCache(userId.toString());

    res.json({
      success: true,
      message: "Order saved!",
      balance: updatedBalance,
      price: executionPrice,
      qty,
    });
  } catch (error) {
    if (error instanceof InsufficientBalanceError) {
      return res.status(400).json({ success: false, message: error.message });
    }

    if (error instanceof IdempotencyKeyReuseError) {
      return res.status(422).json({ success: false, message: error.message });
    }

    // A concurrent request with the same Idempotency-Key committed first:
    // this one rolled back, so answer with the winner's result.
    if (isIdempotencyConflict(error)) {
      const replay = await findIdempotentReplay(userId, idempotencyKey, { name, qty, mode: "BUY" });
      return res.json(replay);
    }

    console.error("Buy order failed:", error);
    res.status(500).json({ success: false, message: "Failed to place order" });
  } finally {
    await session?.endSession();
  }
});

app.post("/sellOrder", verifyUser, orderRateLimiter, async (req, res) => {
  const order = parseOrderRequest(req, sellOrderSchema);
  if (order.error) {
    return res.status(400).json({ success: false, message: order.error });
  }

  const { name, qty, expectedPrice, idempotencyKey } = order;
  const userId = req.user._id;

  let session;
  let updatedBalance;
  let executionPrice;
  let holdingRemoved = false;

  try {
    const replay = await findIdempotentReplay(userId, idempotencyKey, { name, qty, mode: "SELL" });
    if (replay) {
      return res.json(replay);
    }

    executionPrice = priceFeed.getPrice(name);
    if (expectedPrice !== undefined && exceedsSlippage(expectedPrice, executionPrice)) {
      return slippageResponse(res, expectedPrice, executionPrice);
    }

    const saleValue = calculateTotalCost(qty, executionPrice);

    // Same legacy-user safety net as /newOrder: a user's very first trade
    // could be a sell, so the stored balance field must exist before the
    // credit below runs.
    await backfillLegacyBalance(userId);

    session = await mongoose.startSession();

    await session.withTransaction(async () => {
      holdingRemoved = false;

      // Atomic conditional decrement: only matches (and only writes) if the
      // user currently holds at least `qty` shares, so holdings can never
      // go negative even under concurrent sell requests.
      const updatedHolding = await HoldingsModel.findOneAndUpdate(
        { name, user: userId, qty: { $gte: qty } },
        { $inc: { qty: -qty }, $set: { price: executionPrice } },
        { returnDocument: "after", session }
      );

      if (!updatedHolding) {
        // The conditional update didn't tell us *why* it failed to match -
        // this read (same session/snapshot) distinguishes "never owned it"
        // from "owns it, just not enough shares" for a clearer error.
        const existingHolding = await HoldingsModel.findOne({
          name,
          user: userId,
        }).session(session);

        if (!existingHolding) {
          throw new HoldingNotFoundError();
        }

        throw new InsufficientHoldingsError();
      }

      if (updatedHolding.qty === 0) {
        await HoldingsModel.deleteOne({ _id: updatedHolding._id }).session(session);
        holdingRemoved = true;
      }

      // Preserve the holding's average buy price exactly - a sale never
      // changes what the remaining shares were originally bought for.

      const updatedUser = await applyBalanceChange({ _id: userId }, saleValue, session);
      updatedBalance = updatedUser.balance;

      await new OrdersModel({
        name,
        qty,
        price: executionPrice,
        mode: "SELL",
        user: userId,
        idempotencyKey,
        balanceAfter: updatedBalance,
      }).save({ session });
    });

    // Same rule as /newOrder: only invalidate after the transaction has
    // actually committed, and a Redis failure here can't turn this
    // successful sell into a failed response.
    await invalidateUserCache(userId.toString());

    res.json({
      success: true,
      message: "Sell order saved",
      balance: updatedBalance,
      price: executionPrice,
      qty,
      holdingRemoved,
    });
  } catch (error) {
    if (
      error instanceof HoldingNotFoundError ||
      error instanceof InsufficientHoldingsError
    ) {
      return res.status(400).json({ success: false, message: error.message });
    }

    if (error instanceof IdempotencyKeyReuseError) {
      return res.status(422).json({ success: false, message: error.message });
    }

    if (isIdempotencyConflict(error)) {
      const replay = await findIdempotentReplay(userId, idempotencyKey, { name, qty, mode: "SELL" });
      return res.json(replay);
    }

    console.error("Sell order failed:", error);
    res.status(500).json({ success: false, message: "Failed to place sell order" });
  } finally {
    await session?.endSession();
  }
});

// New auth route registration
app.use("/auth", authRoutes);

// Global Error Handler
app.use((err, req, res, next) => {
  // Malformed JSON bodies are the client's fault - answer 400, not 500.
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ success: false, message: "Malformed JSON body" });
  }

  console.error(err.stack);
  res.status(500).json({
    success: false,
    message: "Something went wrong!",
    error: process.env.NODE_ENV === "development" ? err.message : undefined
  });
});

export default app;
