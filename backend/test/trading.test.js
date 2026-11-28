import { describe, test, expect } from "vitest";
import request from "supertest";
import app from "../app.js";
import User from "../model/UserModel.js";
import { OrdersModel } from "../model/OrdersModel.js";
import { signupUser, authed, pinPrices } from "./helpers.js";
import { priceFeed, SYMBOLS } from "../utils/marketPrice.js";

const STARTING_BALANCE = 100000;

const buy = (token, order) =>
  request(app).post("/newOrder").set("Authorization", authed(token)).send(order);

const sell = (token, order) =>
  request(app).post("/sellOrder").set("Authorization", authed(token)).send(order);

const getJson = (token, path) => request(app).get(path).set("Authorization", authed(token));

describe("Buy execution", () => {
  test("a successful buy deducts the correct amount and creates a holding", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });

    const res = await buy(token, { name: "INFY", qty: 10, price: 100 });

    expect(res.status).toBe(200);
    expect(res.body.balance).toBe(STARTING_BALANCE - 1000);

    const holdings = await getJson(token, "/allHoldings");
    expect(holdings.body).toHaveLength(1);
    expect(holdings.body[0]).toMatchObject({ name: "INFY", qty: 10, avg: 100 });
  });

  test("buying the same stock again recalculates the weighted average price", async () => {
    const { token } = await signupUser();
    const prices = pinPrices({ TCS: 100 });

    await buy(token, { name: "TCS", qty: 2, price: 100 });
    prices.set("TCS", 200);
    await buy(token, { name: "TCS", qty: 2, price: 200 });

    const holdings = await getJson(token, "/allHoldings");
    expect(holdings.body).toHaveLength(1);
    expect(holdings.body[0].qty).toBe(4);
    expect(holdings.body[0].avg).toBe(150); // (2*100 + 2*200) / 4
  });

  test("rejects a buy that exceeds the available balance, and leaves the balance unchanged", async () => {
    const { token } = await signupUser();
    pinPrices({ RELIANCE: 5000 });

    const res = await buy(token, { name: "RELIANCE", qty: 1000, price: 5000 });
    expect(res.status).toBe(400);

    const summary = await getJson(token, "/dashboardSummary");
    expect(summary.body.availableMargin).toBe(STARTING_BALANCE);
  });

  test("rejects a buy with a non-positive quantity", async () => {
    const { token } = await signupUser();

    const res = await buy(token, { name: "WIPRO", qty: -5, price: 100 });

    expect(res.status).toBe(400);
  });
});

describe("Server-authoritative pricing (client cannot set the trade price)", () => {
  test("a buy fills at the SERVER's price even when the client sends a different one within tolerance", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });

    // 101 is within the 2% slippage tolerance of 100 - accepted, but the
    // fill price is the server's 100, not the client's 101.
    const res = await buy(token, { name: "INFY", qty: 10, price: 101 });

    expect(res.status).toBe(200);
    expect(res.body.price).toBe(100);
    expect(res.body.balance).toBe(STARTING_BALANCE - 1000);

    const [order] = await OrdersModel.find({ mode: "BUY" }).lean();
    expect(order.price).toBe(100);
  });

  test("the old exploit is closed: buying at a fake low price is refused and charges nothing", async () => {
    const { token } = await signupUser();
    pinPrices({ RELIANCE: 2000 });

    const res = await buy(token, { name: "RELIANCE", qty: 10, price: 0.01 });

    expect(res.status).toBe(409);
    expect(res.body.price).toBe(2000); // tells the client the real price
    const holdings = await getJson(token, "/allHoldings");
    expect(holdings.body).toHaveLength(0);
  });

  test("selling at a fake high price is refused", async () => {
    const { token } = await signupUser();
    pinPrices({ TCS: 100 });
    await buy(token, { name: "TCS", qty: 5 });

    const res = await sell(token, { name: "TCS", qty: 5, price: 1_000_000 });

    expect(res.status).toBe(409);
    const user = await User.findOne({});
    expect(user.balance).toBe(STARTING_BALANCE - 500);
  });

  test("an order without an expected price simply fills at the current market price", async () => {
    const { token } = await signupUser();

    const res = await buy(token, { name: "HUL", qty: 1 });

    expect(res.status).toBe(200);
    expect(res.body.price).toBeGreaterThan(0);
    expect(res.body.balance).toBe(Math.round((STARTING_BALANCE - res.body.price) * 100) / 100);
  });

  test("rejects an unknown stock symbol", async () => {
    const { token } = await signupUser();

    const res = await buy(token, { name: "GOOGL", qty: 1 });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Unknown stock symbol");
  });

  test("rejects a fractional quantity", async () => {
    const { token } = await signupUser();

    const res = await buy(token, { name: "INFY", qty: 1.5 });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Quantity must be a whole number");
  });

  test("balances stay rounded to 2 decimal places across many fractional-price trades", async () => {
    const { token } = await signupUser();
    const prices = pinPrices({ ONGC: 116.83 });

    for (const price of [116.83, 116.79, 117.01]) {
      prices.set("ONGC", price);
      await buy(token, { name: "ONGC", qty: 3 });
    }
    prices.set("ONGC", 117.07);
    await sell(token, { name: "ONGC", qty: 7 });

    const user = await User.findOne({});
    // 100000 - 3*(116.83+116.79+117.01) + 7*117.07 = 99767.6
    expect(user.balance).toBe(99767.6);
    expect(Number.isInteger(Math.round(user.balance * 100))).toBe(true);
  });
});

describe("Sell execution", () => {
  test("a successful sell credits the balance and reduces the holding", async () => {
    const { token } = await signupUser();
    const prices = pinPrices({ INFY: 100 });

    await buy(token, { name: "INFY", qty: 10, price: 100 });
    prices.set("INFY", 120);
    const res = await sell(token, { name: "INFY", qty: 4, price: 120 });

    expect(res.status).toBe(200);
    expect(res.body.balance).toBe(STARTING_BALANCE - 1000 + 480);

    const holdings = await getJson(token, "/allHoldings");
    expect(holdings.body[0].qty).toBe(6);
    // Selling never changes the remaining shares' average buy price.
    expect(holdings.body[0].avg).toBe(100);
  });

  test("selling the entire position removes the holding", async () => {
    const { token } = await signupUser();
    const prices = pinPrices({ TCS: 100 });

    await buy(token, { name: "TCS", qty: 5, price: 100 });
    prices.set("TCS", 110);
    const res = await sell(token, { name: "TCS", qty: 5, price: 110 });

    expect(res.body.holdingRemoved).toBe(true);

    const holdings = await getJson(token, "/allHoldings");
    expect(holdings.body).toHaveLength(0);
  });

  test("rejects selling more shares than owned, and leaves the holding unchanged", async () => {
    const { token } = await signupUser();
    pinPrices({ WIPRO: 100 });

    await buy(token, { name: "WIPRO", qty: 5, price: 100 });
    const res = await sell(token, { name: "WIPRO", qty: 10, price: 100 });

    expect(res.status).toBe(400);

    const holdings = await getJson(token, "/allHoldings");
    expect(holdings.body[0].qty).toBe(5);
  });

  test("rejects selling a stock the user does not own", async () => {
    const { token } = await signupUser();

    const res = await sell(token, { name: "KPITTECH", qty: 1 });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("You do not own this stock");
  });
});

describe("Order history and dashboard summary", () => {
  test("GET /allOrders returns this user's orders, newest first", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100, TCS: 200 });

    await buy(token, { name: "INFY", qty: 1, price: 100 });
    await buy(token, { name: "TCS", qty: 1, price: 200 });

    const res = await getJson(token, "/allOrders");

    expect(res.body).toHaveLength(2);
    expect(res.body[0].name).toBe("TCS");
    expect(res.body[1].name).toBe("INFY");
  });

  test("GET /dashboardSummary reflects investment, current value, and P&L after a trade", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });

    await buy(token, { name: "INFY", qty: 10, price: 100 });

    const res = await getJson(token, "/dashboardSummary");

    expect(res.body.investment).toBe(1000);
    expect(res.body.currentValue).toBe(1000);
    expect(res.body.profitLoss).toBe(0);
    expect(res.body.totalAccountValue).toBe(STARTING_BALANCE - 1000 + 1000);
  });

  test("current value and P&L follow the LIVE market price, not the last trade price", async () => {
    const { token } = await signupUser();
    const prices = pinPrices({ INFY: 100 });
    await buy(token, { name: "INFY", qty: 10 });

    prices.set("INFY", 112.5); // the market moves; no new trade happens

    const summary = await getJson(token, "/dashboardSummary");
    expect(summary.body.currentValue).toBe(1125);
    expect(summary.body.profitLoss).toBe(125);
    expect(summary.body.profitLossPercent).toBe(12.5);

    const holdings = await getJson(token, "/allHoldings");
    expect(holdings.body[0].price).toBe(112.5);
    expect(holdings.body[0].avg).toBe(100);
  });

  test("a legacy holding in a de-listed symbol keeps its last known price", async () => {
    const { token } = await signupUser();
    const user = await User.findOne({});
    const { HoldingsModel } = await import("../model/HoldingsModel.js");
    await HoldingsModel.create({ name: "OLDCO", qty: 2, avg: 50, price: 55, user: user._id });

    const holdings = await getJson(token, "/allHoldings");

    expect(holdings.body[0]).toMatchObject({ name: "OLDCO", price: 55 });
  });
});

describe("GET /prices (polling fallback for real-time prices)", () => {
  test("returns every listed symbol at the same price the trade engine would fill at", async () => {
    const res = await request(app).get("/prices");

    expect(res.status).toBe(200);
    expect(res.body.tickMs).toBe(3000);
    expect(res.body.prices.map((p) => p.symbol).sort()).toEqual([...SYMBOLS].sort());

    const at = Date.parse(res.body.asOf);
    for (const { symbol, price } of res.body.prices) {
      expect(price).toBe(priceFeed.getPrice(symbol, at));
    }
  });

  test("is public - no login needed to see market prices", async () => {
    const res = await request(app).get("/prices");
    expect(res.status).toBe(200);
  });
});
