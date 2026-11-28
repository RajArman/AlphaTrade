import { describe, test, expect, vi } from "vitest";
import express from "express";
import mongoose from "mongoose";
import request from "supertest";
import app from "../app.js";
import { OrdersModel } from "../model/OrdersModel.js";
import { HoldingsModel } from "../model/HoldingsModel.js";
import { signupUser, authed, pinPrices } from "./helpers.js";
import { priceFeed, getTick } from "../utils/marketPrice.js";
import { createUserRateLimiter } from "../utils/userRateLimiter.js";
import { MongoRateLimitStore } from "../utils/mongoRateLimitStore.js";

const buy = (token, order) =>
  request(app).post("/newOrder").set("Authorization", authed(token)).send(order);
const sell = (token, order) =>
  request(app).post("/sellOrder").set("Authorization", authed(token)).send(order);
const getJson = (token, path) => request(app).get(path).set("Authorization", authed(token));

describe("GET /prices/:symbol", () => {
  test("returns the server's current price for a listed symbol", async () => {
    pinPrices({ INFY: 1234.5 });

    const res = await request(app).get("/prices/INFY");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, symbol: "INFY", price: 1234.5, tickMs: 3000 });
    expect(res.body.tick).toBe(getTick(Date.parse(res.body.asOf)));
  });

  test("agrees with the price trades execute at", async () => {
    pinPrices({ TCS: 3100 });
    const { token } = await signupUser();

    const quote = await request(app).get("/prices/TCS");
    const trade = await buy(token, { name: "TCS", qty: 1 });

    expect(trade.body.price).toBe(quote.body.price);
  });

  test("is case-insensitive and handles a URL-encoded symbol (M&M)", async () => {
    const lower = await request(app).get("/prices/infy");
    const encoded = await request(app).get("/prices/M%26M");

    expect(lower.status).toBe(200);
    expect(lower.body.symbol).toBe("INFY");
    expect(encoded.status).toBe(200);
    expect(encoded.body.symbol).toBe("M&M");
    expect(encoded.body.price).toBe(priceFeed.getPrice("M&M", Date.parse(encoded.body.asOf)));
  });

  test("a well-formed but unlisted symbol is 404", async () => {
    const res = await request(app).get("/prices/AAPL");

    expect(res.status).toBe(404);
    expect(res.body.message).toBe("Unknown stock symbol");
  });

  test("a malformed symbol is rejected with 400 before any lookup", async () => {
    const badChars = await request(app).get("/prices/IN%24FY"); // IN$FY
    const tooLong = await request(app).get(`/prices/${"A".repeat(21)}`);

    expect(badChars.status).toBe(400);
    expect(tooLong.status).toBe(400);
    expect(badChars.body.message).toBe("Invalid stock symbol");
  });

  test("needs no login (public market data, like /prices)", async () => {
    const res = await request(app).get("/prices/WIPRO");
    expect(res.status).toBe(200);
  });
});

describe("GET /orders/:id", () => {
  const placeOrder = async (token) => {
    await buy(token, { name: "INFY", qty: 3 });
    const orders = await getJson(token, "/allOrders");
    return orders.body[0];
  };

  test("returns the user's own order", async () => {
    pinPrices({ INFY: 100 });
    const { token } = await signupUser();
    const placed = await placeOrder(token);

    const res = await getJson(token, `/orders/${placed._id}`);

    expect(res.status).toBe(200);
    expect(res.body.order).toMatchObject({ _id: placed._id, name: "INFY", qty: 3, price: 100, mode: "BUY" });
    expect(res.body.order.balanceAfter).toBe(100000 - 300);
  });

  test("another user's order is 404 - identical to a non-existent id (no existence leak)", async () => {
    const owner = await signupUser();
    const other = await signupUser();
    const placed = await placeOrder(owner.token);

    const stolen = await getJson(other.token, `/orders/${placed._id}`);
    const missing = await getJson(other.token, `/orders/${new mongoose.Types.ObjectId()}`);

    expect(stolen.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(stolen.body).toEqual(missing.body);
  });

  test("a malformed id is 400, not a 500 from a cast error", async () => {
    const { token } = await signupUser();

    const res = await getJson(token, "/orders/not-an-object-id");

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Invalid order id");
  });

  test("requires authentication", async () => {
    const res = await request(app).get(`/orders/${new mongoose.Types.ObjectId()}`);
    expect(res.status).toBe(401);
  });

  test("a database failure is a 500 with a generic message", async () => {
    const { token } = await signupUser();
    vi.spyOn(OrdersModel, "findOne").mockImplementation(() => ({
      lean: () => Promise.reject(new Error("db down")),
    }));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await getJson(token, `/orders/${new mongoose.Types.ObjectId()}`);

    expect(res.status).toBe(500);
    expect(res.body.message).toBe("Failed to fetch order");
  });
});

describe("GET /portfolio/allocation", () => {
  test("a new account is 100% cash", async () => {
    const { token } = await signupUser();

    const res = await getJson(token, "/portfolio/allocation");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      cash: 100000,
      holdingsValue: 0,
      totalAccountValue: 100000,
      cashPercent: 100,
      allocations: [],
    });
  });

  test("weights each holding at LIVE prices, largest first", async () => {
    const prices = pinPrices({ INFY: 100, TCS: 1000 });
    const { token } = await signupUser();
    await buy(token, { name: "INFY", qty: 10 }); // 1000
    await buy(token, { name: "TCS", qty: 3 }); // 3000 -> cash 96000

    prices.set("INFY", 300); // INFY now worth 3000; TCS 3000 -> tie, name order
    const res = await getJson(token, "/portfolio/allocation");

    expect(res.body.holdingsValue).toBe(6000);
    expect(res.body.totalAccountValue).toBe(102000);
    expect(res.body.allocations.map((a) => [a.name, a.currentValue, a.portfolioPercent])).toEqual([
      ["INFY", 3000, 50],
      ["TCS", 3000, 50],
    ]);
    expect(res.body.cashPercent).toBe(94.12);
  });

  test("reflects a new trade immediately (cache invalidated after commit)", async () => {
    pinPrices({ WIPRO: 500 });
    const { token } = await signupUser();
    await getJson(token, "/portfolio/allocation"); // warm the read path

    await buy(token, { name: "WIPRO", qty: 2 });
    const res = await getJson(token, "/portfolio/allocation");

    expect(res.body.allocations).toHaveLength(1);
    expect(res.body.cash).toBe(99000);
  });

  test("only ever includes the caller's own holdings", async () => {
    pinPrices({ INFY: 100 });
    const userA = await signupUser();
    const userB = await signupUser();
    await buy(userA.token, { name: "INFY", qty: 5 });

    const res = await getJson(userB.token, "/portfolio/allocation");

    expect(res.body.allocations).toEqual([]);
    expect(res.body.cash).toBe(100000);
  });

  test("requires authentication", async () => {
    expect((await request(app).get("/portfolio/allocation")).status).toBe(401);
  });
});

describe("GET /portfolio/performance", () => {
  test("a new account has zero return", async () => {
    const { token } = await signupUser();

    const res = await getJson(token, "/portfolio/performance");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      openingBalance: 100000,
      totalAccountValue: 100000,
      totalReturn: 0,
      realisedPnL: 0,
      unrealisedPnL: 0,
      tradeCount: 0,
      bySymbol: [],
    });
  });

  test("splits total return into realised (closed) and unrealised (open, live-priced) P&L", async () => {
    const prices = pinPrices({ INFY: 100 });
    const { token } = await signupUser();
    await buy(token, { name: "INFY", qty: 10 }); // -1000
    prices.set("INFY", 130);
    await sell(token, { name: "INFY", qty: 4 }); // +520, realised 4 x 30 = 120
    prices.set("INFY", 150); // 6 left @ avg 100 -> unrealised 300

    const res = await getJson(token, "/portfolio/performance");

    expect(res.body).toMatchObject({
      cash: 99520,
      holdingsValue: 900,
      totalAccountValue: 100420,
      totalReturn: 420,
      totalReturnPercent: 0.42,
      realisedPnL: 120,
      unrealisedPnL: 300,
      tradeCount: 2,
      unmatchedSellQty: 0,
    });
    expect(res.body.realisedPnL + res.body.unrealisedPnL).toBe(res.body.totalReturn);
    expect(res.body.bySymbol).toEqual([
      { name: "INFY", qtyHeld: 6, realisedPnL: 120, unrealisedPnL: 300, buys: 1, sells: 1 },
    ]);
  });

  test("keeps the realised P&L of a fully closed position", async () => {
    const prices = pinPrices({ TCS: 1000 });
    const { token } = await signupUser();
    await buy(token, { name: "TCS", qty: 2 });
    prices.set("TCS", 950);
    await sell(token, { name: "TCS", qty: 2 });

    const res = await getJson(token, "/portfolio/performance");

    expect(res.body.realisedPnL).toBe(-100);
    expect(res.body.totalReturn).toBe(-100);
    expect(res.body.bySymbol).toEqual([
      { name: "TCS", qtyHeld: 0, realisedPnL: -100, unrealisedPnL: 0, buys: 1, sells: 1 },
    ]);
  });

  test("only ever uses the caller's own orders and holdings", async () => {
    const prices = pinPrices({ INFY: 100 });
    const userA = await signupUser();
    const userB = await signupUser();
    await buy(userA.token, { name: "INFY", qty: 10 });
    prices.set("INFY", 200);

    const a = await getJson(userA.token, "/portfolio/performance");
    const b = await getJson(userB.token, "/portfolio/performance");

    expect(a.body.unrealisedPnL).toBe(1000);
    expect(b.body).toMatchObject({ totalReturn: 0, tradeCount: 0, bySymbol: [] });
  });

  test("requires authentication", async () => {
    expect((await request(app).get("/portfolio/performance")).status).toBe(401);
  });
});

describe("Portfolio analytics failure handling", () => {
  test.each(["/portfolio/allocation", "/portfolio/performance"])(
    "%s answers 500 with a generic message when the database fails",
    async (path) => {
      const { token } = await signupUser();
      vi.spyOn(HoldingsModel, "find").mockImplementation(() => ({
        lean: () => Promise.reject(new Error("db down")),
      }));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await getJson(token, path);

      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.message).not.toMatch(/db down/);
    }
  );
});

describe("Per-user rate limiting", () => {
  // A minimal app: a stand-in auth middleware sets req.user from a header,
  // exactly where verifyUser would.
  const buildLimitedApp = (limit, store = new MongoRateLimitStore({ prefix: "u-test:" })) => {
    const limited = express();
    limited.get(
      "/x",
      (req, res, next) => {
        req.user = { _id: req.get("X-User") };
        next();
      },
      createUserRateLimiter({ prefix: "u-test:", limit, skip: () => false, store }),
      (req, res) => res.json({ ok: true })
    );
    return limited;
  };

  test("counts per user id, not per IP: one user hitting the limit doesn't block another on the same IP", async () => {
    const limited = buildLimitedApp(2);
    const as = (user) => request(limited).get("/x").set("X-User", user).set("X-Forwarded-For", "203.0.113.9");

    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await as("user-a")).status);
    const other = await as("user-b");

    expect(statuses).toEqual([200, 200, 429]);
    expect(other.status).toBe(200);
  });

  test("the counter is shared across instances (MongoDB store)", async () => {
    const instance1 = buildLimitedApp(2);
    const instance2 = buildLimitedApp(2);
    const hit = (inst) => request(inst).get("/x").set("X-User", "user-c");

    const statuses = [(await hit(instance1)).status, (await hit(instance2)).status, (await hit(instance1)).status];

    expect(statuses).toEqual([200, 200, 429]);
  });

  test("the real order routes are limited to 30 requests per minute per user", async () => {
    const { token } = await signupUser();
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production"; // the limiters skip only in "test"

    try {
      const statuses = [];
      // Invalid bodies: the limiter runs before validation, so these still count.
      for (let i = 0; i < 31; i++) {
        statuses.push((await buy(token, {})).status);
      }

      expect(statuses.slice(0, 30).every((s) => s === 400)).toBe(true);
      expect(statuses[30]).toBe(429);
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});
