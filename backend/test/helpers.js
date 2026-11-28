import request from "supertest";
import { vi } from "vitest";
import app from "../app.js";
import { priceFeed } from "../utils/marketPrice.js";

let counter = 0;

// Unique-enough email/username per call so tests can run in any order
// without colliding on the User model's unique constraints.
export const uniqueUser = (overrides = {}) => {
  counter += 1;
  return {
    email: `trader${Date.now()}${counter}@example.com`,
    username: `trader${Date.now()}${counter}`,
    password: "secret123",
    ...overrides,
  };
};

// Signs up and then logs the user in the way the dashboard does: redeem
// the one-time login code at POST /auth/exchange for a session token.
export const signupUser = async (overrides = {}) => {
  const payload = uniqueUser(overrides);
  const res = await request(app).post("/auth/signup").send(payload);
  const exchange = await request(app).post("/auth/exchange").send({ code: res.body.loginCode });
  return { res, payload, token: exchange.body.token, loginCode: res.body.loginCode };
};

export const authed = (token) => `Bearer ${token}`;

// Prices are decided by the server (utils/marketPrice.js). Tests pin exact
// prices per symbol so arithmetic assertions stay readable; symbols not
// pinned keep the real deterministic engine price.
export const pinPrices = (prices) => {
  const realGetPrice = priceFeed.getPrice.bind(priceFeed);
  const pinned = { ...prices };
  const spy = vi
    .spyOn(priceFeed, "getPrice")
    .mockImplementation((symbol, at) => (symbol in pinned ? pinned[symbol] : realGetPrice(symbol, at)));

  return {
    set: (symbol, price) => {
      pinned[symbol] = price;
    },
    restore: () => spy.mockRestore(),
  };
};
