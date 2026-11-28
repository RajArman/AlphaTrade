import { describe, test, expect } from "vitest";
import request from "supertest";
import app from "../app.js";
import User from "../model/UserModel.js";
import { HoldingsModel } from "../model/HoldingsModel.js";
import { OrdersModel } from "../model/OrdersModel.js";
import { signupUser, authed, pinPrices } from "./helpers.js";

// These tests fire many requests AT THE SAME TIME (Promise.all) against a
// real MongoDB replica set, to prove the guarantees that matter for money:
// no overdraft, no overselling, no duplicate holdings, no double execution.

const buy = (token, order, headers = {}) =>
  request(app).post("/newOrder").set("Authorization", authed(token)).set(headers).send(order);

const sell = (token, order, headers = {}) =>
  request(app).post("/sellOrder").set("Authorization", authed(token)).set(headers).send(order);

const statuses = (responses) => responses.map((r) => r.status);

describe("Concurrent trading", () => {
  test("20 simultaneous buys that together exceed the balance: exactly the affordable ones succeed", async () => {
    const { token } = await signupUser();
    // Each order costs 14,000. 100,000 covers 7 of them (98,000), not 8.
    pinPrices({ TCS: 1400 });

    const responses = await Promise.all(
      Array.from({ length: 20 }, () => buy(token, { name: "TCS", qty: 10 }))
    );

    const ok = statuses(responses).filter((s) => s === 200).length;
    const rejected = statuses(responses).filter((s) => s === 400).length;
    expect(ok).toBe(7);
    expect(rejected).toBe(13);

    const user = await User.findOne({});
    expect(user.balance).toBe(2000); // 100,000 - 7 * 14,000, never negative

    const holdings = await HoldingsModel.find({});
    expect(holdings).toHaveLength(1);
    expect(holdings[0].qty).toBe(70);
    expect(await OrdersModel.countDocuments({ mode: "BUY" })).toBe(7);
  }, 60000);

  test("10 simultaneous sells of 5 shares from a 20-share holding: exactly 4 succeed, none oversell", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });
    await buy(token, { name: "INFY", qty: 20 });

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => sell(token, { name: "INFY", qty: 5 }))
    );

    expect(statuses(responses).filter((s) => s === 200)).toHaveLength(4);
    expect(statuses(responses).filter((s) => s === 400)).toHaveLength(6);

    // The holding was fully sold and removed; the balance is exactly
    // back to the start (bought 20 @ 100, sold 20 @ 100).
    expect(await HoldingsModel.countDocuments({})).toBe(0);
    const user = await User.findOne({});
    expect(user.balance).toBe(100000);
  }, 60000);

  test("concurrent FIRST buys of the same stock create one holding, not duplicates", async () => {
    const { token } = await signupUser();
    pinPrices({ WIPRO: 100 });

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => buy(token, { name: "WIPRO", qty: 1 }))
    );

    expect(statuses(responses).every((s) => s === 200)).toBe(true);
    const holdings = await HoldingsModel.find({ name: "WIPRO" });
    expect(holdings).toHaveLength(1);
    expect(holdings[0].qty).toBe(8);
    expect(holdings[0].avg).toBe(100);
  }, 60000);

  test("concurrent buys and sells by the same user keep balance + holding value consistent", async () => {
    const { token } = await signupUser();
    pinPrices({ HUL: 500 });
    await buy(token, { name: "HUL", qty: 10 });

    await Promise.all([
      ...Array.from({ length: 5 }, () => buy(token, { name: "HUL", qty: 2 })),
      ...Array.from({ length: 5 }, () => sell(token, { name: "HUL", qty: 2 })),
    ]);

    // Every trade is at 500, so cash + shares * 500 must equal the start,
    // whatever order the trades happened to commit in.
    const user = await User.findOne({});
    const holding = await HoldingsModel.findOne({ name: "HUL" });
    const sharesValue = (holding?.qty ?? 0) * 500;
    expect(user.balance + sharesValue).toBe(100000);
  }, 60000);
});

describe("Idempotent orders (Idempotency-Key)", () => {
  const key = "order-2f6c7a1e-0b4d-4f2a-9c1e";

  test("retrying a buy with the same key executes it once and returns the original result", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });

    const first = await buy(token, { name: "INFY", qty: 3 }, { "Idempotency-Key": key });
    const retry = await buy(token, { name: "INFY", qty: 3 }, { "Idempotency-Key": key });

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(retry.body.idempotentReplay).toBe(true);
    expect(retry.body.balance).toBe(first.body.balance);
    expect(await OrdersModel.countDocuments({})).toBe(1);

    const user = await User.findOne({});
    expect(user.balance).toBe(99700);
  });

  test("a double-click (two identical requests at the same instant) executes once", async () => {
    const { token } = await signupUser();
    pinPrices({ TCS: 1000 });

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => buy(token, { name: "TCS", qty: 1 }, { "Idempotency-Key": key }))
    );

    expect(statuses(responses).every((s) => s === 200)).toBe(true);
    expect(await OrdersModel.countDocuments({})).toBe(1);
    const user = await User.findOne({});
    expect(user.balance).toBe(99000);
  }, 60000);

  test("sell orders are idempotent too", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });
    await buy(token, { name: "INFY", qty: 10 });

    await sell(token, { name: "INFY", qty: 4 }, { "Idempotency-Key": key });
    const retry = await sell(token, { name: "INFY", qty: 4 }, { "Idempotency-Key": key });

    expect(retry.body.idempotentReplay).toBe(true);
    const holding = await HoldingsModel.findOne({});
    expect(holding.qty).toBe(6);
  });

  test("reusing a key for a DIFFERENT order is rejected instead of silently replaying", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });

    await buy(token, { name: "INFY", qty: 1 }, { "Idempotency-Key": key });
    const misuse = await buy(token, { name: "INFY", qty: 2 }, { "Idempotency-Key": key });

    expect(misuse.status).toBe(422);
    expect(await OrdersModel.countDocuments({})).toBe(1);
  });

  test("the same key used by two different users doesn't collide", async () => {
    const userA = await signupUser();
    const userB = await signupUser();
    pinPrices({ INFY: 100 });

    const a = await buy(userA.token, { name: "INFY", qty: 1 }, { "Idempotency-Key": key });
    const b = await buy(userB.token, { name: "INFY", qty: 1 }, { "Idempotency-Key": key });

    expect(a.body.idempotentReplay).toBeUndefined();
    expect(b.body.idempotentReplay).toBeUndefined();
    expect(await OrdersModel.countDocuments({})).toBe(2);
  });

  test("a malformed Idempotency-Key is rejected with 400", async () => {
    const { token } = await signupUser();

    const res = await buy(token, { name: "INFY", qty: 1 }, { "Idempotency-Key": "bad key!" });

    expect(res.status).toBe(400);
  });
});
