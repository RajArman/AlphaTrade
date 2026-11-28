import { describe, test, expect, vi, afterEach } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../app.js";
import User from "../model/UserModel.js";
import { HoldingsModel } from "../model/HoldingsModel.js";
import { OrdersModel } from "../model/OrdersModel.js";
import { configureCache, cacheStats, resetCacheStats } from "../utils/cache.js";
import { priceFeed } from "../utils/marketPrice.js";
import { signupUser, authed, pinPrices } from "./helpers.js";

// A tiny in-memory stand-in for Redis that implements exactly the surface
// cache.js uses. It lets these tests check the ROUTES' caching behaviour
// (hit, miss, invalidation, outage) end to end against real MongoDB.
const createFakeRedis = () => {
  const store = new Map();
  return {
    store,
    isReady: true,
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      store.set(key, value);
      return "OK";
    },
    del: async (keys) => {
      [].concat(keys).forEach((key) => store.delete(key));
      return 1;
    },
  };
};

const get = (token, path) => request(app).get(path).set("Authorization", authed(token));

afterEach(() => {
  configureCache(null);
});

describe("Redis read-through cache on holdings and orders", () => {
  test("the second read is served from the cache without querying MongoDB", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });
    await request(app).post("/newOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 2 });

    configureCache(createFakeRedis());
    resetCacheStats();
    const findSpy = vi.spyOn(HoldingsModel, "find");

    const first = await get(token, "/allHoldings");
    const second = await get(token, "/allHoldings");

    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(second.body).toEqual(first.body);
    expect(cacheStats).toMatchObject({ hits: 1, misses: 1 });
  });

  test("/dashboardSummary and /allHoldings share one cached holdings read", async () => {
    const { token } = await signupUser();
    configureCache(createFakeRedis());
    const findSpy = vi.spyOn(HoldingsModel, "find");

    await get(token, "/allHoldings");
    await get(token, "/dashboardSummary");

    expect(findSpy).toHaveBeenCalledTimes(1);
  });

  test("order history is cached too", async () => {
    const { token } = await signupUser();
    configureCache(createFakeRedis());
    const findSpy = vi.spyOn(OrdersModel, "find");

    await get(token, "/allOrders");
    await get(token, "/allOrders");

    expect(findSpy).toHaveBeenCalledTimes(1);
  });

  test("a committed trade invalidates the cache, so the next read shows the new holding", async () => {
    const { token } = await signupUser();
    const redis = createFakeRedis();
    configureCache(redis);
    pinPrices({ TCS: 1000 });

    expect((await get(token, "/allHoldings")).body).toHaveLength(0); // cached: []
    expect((await get(token, "/allOrders")).body).toHaveLength(0);

    await request(app).post("/newOrder").set("Authorization", authed(token)).send({ name: "TCS", qty: 1 });

    expect(redis.store.size).toBe(0); // both namespaces dropped in one DEL
    expect((await get(token, "/allHoldings")).body).toHaveLength(1);
    expect((await get(token, "/allOrders")).body).toHaveLength(1);
  });

  test("a REJECTED trade leaves the cache untouched", async () => {
    const { token } = await signupUser();
    const redis = createFakeRedis();
    configureCache(redis);

    await get(token, "/allHoldings");
    const res = await request(app).post("/sellOrder").set("Authorization", authed(token)).send({ name: "TCS", qty: 1 });

    expect(res.status).toBe(400);
    expect(redis.store.size).toBe(1);
  });

  test("cached holdings still get live prices applied at response time", async () => {
    const { token } = await signupUser();
    const prices = pinPrices({ INFY: 100 });
    await request(app).post("/newOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 10 });
    configureCache(createFakeRedis());

    await get(token, "/dashboardSummary"); // populates the cache
    prices.set("INFY", 105);
    const summary = await get(token, "/dashboardSummary"); // cache hit

    expect(summary.body.currentValue).toBe(1050);
  });

  test("a Redis outage falls back to MongoDB and the request still succeeds", async () => {
    const { token } = await signupUser();
    configureCache({
      isReady: true,
      get: async () => {
        throw new Error("ECONNRESET");
      },
      set: async () => {
        throw new Error("ECONNRESET");
      },
      del: async () => {
        throw new Error("ECONNRESET");
      },
    });

    const res = await get(token, "/dashboardSummary");

    expect(res.status).toBe(200);
    expect(res.body.availableMargin).toBe(100000);
  });
});

describe("Authentication middleware", () => {
  test("accepts the token from the httpOnly cookie", async () => {
    const { token } = await signupUser();

    const res = await request(app).get("/auth/me").set("Cookie", `token=${token}`);

    expect(res.status).toBe(200);
  });

  test("rejects an expired token", async () => {
    const { token } = await signupUser();
    const { id } = jwt.decode(token);
    const expired = jwt.sign({ id, exp: Math.floor(Date.now() / 1000) - 10 }, process.env.TOKEN_KEY);

    const res = await request(app).get("/allHoldings").set("Authorization", authed(expired));

    expect(res.status).toBe(401);
  });

  test("rejects a token signed with a different secret", async () => {
    const { token } = await signupUser();
    const { id } = jwt.decode(token);
    const forged = jwt.sign({ id }, "not-the-real-secret");

    const res = await request(app).get("/allHoldings").set("Authorization", authed(forged));

    expect(res.status).toBe(401);
  });

  test("rejects a valid token whose user no longer exists", async () => {
    const { token } = await signupUser();
    await User.deleteMany({});

    const res = await request(app).get("/dashboardSummary").set("Authorization", authed(token));

    expect(res.status).toBe(401);
    expect(res.body.message).toBe("User not found");
  });

  test("never returns the password hash from /auth/me", async () => {
    const { token } = await signupUser();

    const res = await request(app).get("/auth/me").set("Authorization", authed(token));

    expect(res.body.user.password).toBeUndefined();
  });
});

describe("Error handling", () => {
  test("malformed JSON gets 400, not 500", async () => {
    const res = await request(app)
      .post("/auth/login")
      .set("Content-Type", "application/json")
      .send('{"email": "broken');

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Malformed JSON body");
  });

  test("a database failure on the summary returns a clean 500", async () => {
    const { token } = await signupUser();
    vi.spyOn(HoldingsModel, "find").mockImplementation(() => {
      throw new Error("db down");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await get(token, "/dashboardSummary");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, message: "Failed to fetch dashboard summary" });
  });

  test("an unexpected failure on a plain read route goes through the global error handler", async () => {
    const { token } = await signupUser();
    vi.spyOn(OrdersModel, "find").mockImplementation(() => {
      throw new Error("db down");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await get(token, "/allOrders");

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBeUndefined(); // no internals leaked outside development
  });

  test("an unexpected failure during a buy returns 500 and changes nothing", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });
    vi.spyOn(OrdersModel.prototype, "save").mockRejectedValue(new Error("disk full"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await request(app).post("/newOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 1 });

    expect(res.status).toBe(500);
    // The balance debit and holding write in the same transaction rolled back.
    expect((await User.findOne({})).balance).toBe(100000);
    expect(await HoldingsModel.countDocuments({})).toBe(0);
  });

  test("an unexpected failure during a sell returns 500 and changes nothing", async () => {
    const { token } = await signupUser();
    pinPrices({ INFY: 100 });
    await request(app).post("/newOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 2 });
    vi.spyOn(OrdersModel.prototype, "save").mockRejectedValue(new Error("disk full"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await request(app).post("/sellOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 2 });

    expect(res.status).toBe(500);
    expect((await User.findOne({})).balance).toBe(99800);
    expect((await HoldingsModel.findOne({})).qty).toBe(2);
  });

  test("legacy users without a stored balance are backfilled on their first trade", async () => {
    const { token } = await signupUser();
    await User.collection.updateMany({}, { $unset: { balance: "" } });
    pinPrices({ INFY: 100 });

    const res = await request(app).post("/sellOrder").set("Authorization", authed(token)).send({ name: "INFY", qty: 1 });
    expect(res.status).toBe(400); // owns nothing - but the backfill ran first

    const raw = await User.collection.findOne({});
    expect(raw.balance).toBe(100000);
  });

  test("the price engine is consulted for every order (never the request body)", async () => {
    const { token } = await signupUser();
    const spy = vi.spyOn(priceFeed, "getPrice");

    await request(app).post("/newOrder").set("Authorization", authed(token)).send({ name: "ONGC", qty: 1 });

    expect(spy).toHaveBeenCalledWith("ONGC");
  });
});
