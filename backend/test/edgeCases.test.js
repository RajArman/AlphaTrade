import { describe, test, expect, vi } from "vitest";
import request from "supertest";
import app from "../app.js";
import User from "../model/UserModel.js";
import { OrdersModel } from "../model/OrdersModel.js";
import { createRedisClient, configureCache, closeCache, getCacheClient, invalidateUserCache } from "../utils/cache.js";
import { createToken } from "../utils/createToken.js";
import { priceFeed, UnknownSymbolError } from "../utils/marketPrice.js";
import { uniqueUser, signupUser, authed, pinPrices } from "./helpers.js";

const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

describe("Signup race and auth failure paths", () => {
  test("simultaneous signups with the same email: exactly one account, the rest get 409", async () => {
    const payload = uniqueUser();

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        request(app).post("/auth/signup").send({ ...payload, username: `${payload.username}x${i}` })
      )
    );

    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    expect(await User.countDocuments({ email: payload.email })).toBe(1);
  });

  test("an unexpected signup failure returns 500 without leaking internals", async () => {
    quiet();
    vi.spyOn(User, "create").mockRejectedValue(new Error("db exploded"));

    const res = await request(app).post("/auth/signup").send(uniqueUser());

    expect(res.status).toBe(500);
    expect(res.body.error).toBeUndefined();
  });

  test("in development mode, signup failures include the error message for debugging", async () => {
    quiet();
    vi.spyOn(User, "create").mockRejectedValue(new Error("db exploded"));
    vi.stubEnv("NODE_ENV", "development");

    const res = await request(app).post("/auth/signup").send(uniqueUser());
    vi.unstubAllEnvs();

    expect(res.body.error).toBe("db exploded");
  });

  test("an unexpected login failure returns 500", async () => {
    quiet();
    vi.spyOn(User, "findOne").mockRejectedValue(new Error("db exploded"));

    const res = await request(app).post("/auth/login").send({ email: "a@b.com", password: "secret123" });

    expect(res.status).toBe(500);
  });

  test("an unexpected failure during code exchange returns 500", async () => {
    quiet();
    vi.spyOn(User, "findById").mockRejectedValue(new Error("db exploded"));
    const signup = await request(app).post("/auth/signup").send(uniqueUser());

    const res = await request(app).post("/auth/exchange").send({ code: signup.body.loginCode });

    expect(res.status).toBe(500);
  });

  test("tokens can't be minted without a configured secret", () => {
    vi.stubEnv("TOKEN_KEY", "");
    expect(() => createToken("user-1")).toThrow("TOKEN_KEY environment variable is not set");
    vi.unstubAllEnvs();
  });

  test("the global error handler exposes the message only in development", async () => {
    const { token } = await signupUser();
    quiet();
    vi.spyOn(OrdersModel, "find").mockImplementation(() => {
      throw new Error("boom");
    });
    vi.stubEnv("NODE_ENV", "development");

    const res = await request(app).get("/allOrders").set("Authorization", authed(token));
    vi.unstubAllEnvs();

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("boom");
  });
});

describe("Sell-side request validation and idempotency", () => {
  const key = "sell-key-7d1c9e2a-44b0";

  test("an invalid sell request is rejected with 400 before touching the database", async () => {
    const { token } = await signupUser();

    const res = await request(app).post("/sellOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 0 });

    expect(res.status).toBe(400);
  });

  test("reusing a sell key for a different quantity is rejected", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });
    await request(app).post("/newOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 10 });

    await request(app).post("/sellOrder").set("Authorization", authed(token)).set("Idempotency-Key", key).send({ name: "INFY", qty: 1 });
    const misuse = await request(app).post("/sellOrder").set("Authorization", authed(token)).set("Idempotency-Key", key).send({ name: "INFY", qty: 2 });

    expect(misuse.status).toBe(422);
  });

  test("simultaneous identical sells with one key execute once", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });
    await request(app).post("/newOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 10 });

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app).post("/sellOrder").set("Authorization", authed(token)).set("Idempotency-Key", key).send({ name: "INFY", qty: 3 })
      )
    );

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await OrdersModel.countDocuments({ mode: "SELL" })).toBe(1);
    expect((await User.findOne({})).balance).toBe(99000 + 300);
  }, 60000);

  test("selling more than owned explains the difference from not owning the stock", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });
    await request(app).post("/newOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 1 });

    const res = await request(app).post("/sellOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 5 });

    expect(res.body.message).toBe("You do not own enough shares to sell this quantity");
  });

  test("a buy rejected for slippage leaves no trace (no order, no balance change)", async () => {
    const { token } = await signupUser();
    pinPrices({ TCS: 3000 });

    const res = await request(app).post("/newOrder").set("Authorization", authed(token)).send({ name: "TCS", qty: 1, price: 2900 });

    expect(res.status).toBe(409);
    expect(await OrdersModel.countDocuments({})).toBe(0);
    expect((await User.findOne({})).balance).toBe(100000);
  });
});

describe("Price engine guards", () => {
  test("pricing an unlisted symbol throws a typed error", () => {
    expect(() => priceFeed.getPrice("NOTASTOCK")).toThrow(UnknownSymbolError);
  });
});

describe("Redis client lifecycle", () => {
  test("connection errors are logged once per distinct message, never thrown", async () => {
    const logSpy = quiet();
    const handlers = {};
    const fake = {
      on: (event, handler) => {
        handlers[event] = handler;
      },
      connect: () => Promise.resolve(),
    };

    createRedisClient("redis://localhost:6379", () => fake);
    handlers.error(new Error("ECONNREFUSED"));
    handlers.error(new Error("ECONNREFUSED"));
    handlers.error(new Error("ETIMEDOUT"));

    expect(logSpy).toHaveBeenCalledTimes(2);
  });

  test("a failed initial connection is caught and logged, not an unhandled rejection", async () => {
    const logSpy = quiet();
    createRedisClient("redis://localhost:6379", () => ({
      on: () => {},
      connect: () => Promise.reject(new Error("ECONNREFUSED")),
    }));

    await new Promise((resolve) => setImmediate(resolve));

    expect(logSpy).toHaveBeenCalledWith(
      "Redis initial connection failed - caching disabled:",
      "ECONNREFUSED"
    );
  });

  test("closeCache quits an open client and disables caching", async () => {
    const quit = vi.fn().mockResolvedValue("OK");
    configureCache({ isOpen: true, isReady: true, quit });

    await closeCache();

    expect(quit).toHaveBeenCalledOnce();
    expect(getCacheClient()).toBeNull();
  });

  test("closeCache is a no-op when nothing is connected", async () => {
    configureCache(null);
    await expect(closeCache()).resolves.toBeUndefined();
  });

  test("an invalidation failure is logged but never fails the trade", async () => {
    quiet();
    await expect(
      invalidateUserCache("user-1", {
        isReady: true,
        del: async () => {
          throw new Error("ECONNRESET");
        },
      })
    ).resolves.toBeUndefined();
  });
});
