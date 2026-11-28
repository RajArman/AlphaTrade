import test from "node:test";
import assert from "node:assert/strict";

import {
  CACHE_NAMESPACES,
  CACHE_TTL_SECONDS,
  buildCacheKey,
  getCached,
  setCached,
  invalidateUserCache,
  readThrough,
  createRedisClient,
  cacheStats,
  resetCacheStats,
} from "../utils/cache.js";

// These tests use small fake Redis clients (plain objects implementing the
// get/set/del/isReady surface cache.js actually calls) - no real Redis
// server or live MongoDB is used or required anywhere here. Every
// exported function accepts an optional client override for exactly this
// purpose.

const { HOLDINGS, ORDERS } = CACHE_NAMESPACES;

const fakeReadyClient = (overrides = {}) => ({
  isReady: true,
  get: async () => null,
  set: async () => "OK",
  del: async () => 1,
  ...overrides,
});

test("buildCacheKey produces a namespaced, user-specific key", () => {
  assert.equal(buildCacheKey(HOLDINGS, "abc123"), "holdings:abc123");
  assert.equal(buildCacheKey(ORDERS, "abc123"), "orders:abc123");
});

test("buildCacheKey never collides across different users", () => {
  assert.notEqual(buildCacheKey(HOLDINGS, "user-a"), buildCacheKey(HOLDINGS, "user-b"));
});

test("getCached returns the parsed value on a cache hit and counts the hit", async () => {
  resetCacheStats();
  const stored = [{ name: "INFY", qty: 5, avg: 100 }];
  let requestedKey;

  const client = fakeReadyClient({
    get: async (key) => {
      requestedKey = key;
      return JSON.stringify(stored);
    },
  });

  const result = await getCached(HOLDINGS, "user-1", client);

  assert.equal(requestedKey, "holdings:user-1");
  assert.deepEqual(result, stored);
  assert.equal(cacheStats.hits, 1);
});

test("getCached returns null on a cache miss and counts the miss", async () => {
  resetCacheStats();
  const client = fakeReadyClient({ get: async () => null });

  const result = await getCached(HOLDINGS, "user-1", client);

  assert.equal(result, null);
  assert.equal(cacheStats.misses, 1);
});

test("getCached falls back to null when Redis GET fails", async () => {
  resetCacheStats();
  const client = fakeReadyClient({
    get: async () => {
      throw new Error("connection lost");
    },
  });

  const result = await getCached(HOLDINGS, "user-1", client);

  assert.equal(result, null);
  assert.equal(cacheStats.errors, 1);
});

test("setCached stores JSON with the correct key and TTL", async () => {
  let calledWith;

  const client = fakeReadyClient({
    set: async (key, value, options) => {
      calledWith = { key, value, options };
      return "OK";
    },
  });

  await setCached(ORDERS, "user-1", [{ name: "TCS" }], client);

  assert.equal(calledWith.key, "orders:user-1");
  assert.deepEqual(JSON.parse(calledWith.value), [{ name: "TCS" }]);
  assert.deepEqual(calledWith.options, { expiration: { type: "EX", value: CACHE_TTL_SECONDS } });
  assert.equal(CACHE_TTL_SECONDS, 60);
});

test("setCached does not throw when Redis SET fails", async () => {
  const client = fakeReadyClient({
    set: async () => {
      throw new Error("write failed");
    },
  });

  await assert.doesNotReject(setCached(HOLDINGS, "user-1", [], client));
});

test("invalidateUserCache deletes every namespace for that user in ONE round trip", async () => {
  const calls = [];

  const client = fakeReadyClient({
    del: async (keys) => {
      calls.push(keys);
      return 2;
    },
  });

  await invalidateUserCache("user-42", client);

  assert.equal(calls.length, 1);
  assert.deepEqual([...calls[0]].sort(), ["holdings:user-42", "orders:user-42"]);
});

test("invalidateUserCache does not throw when Redis DELETE fails", async () => {
  const client = fakeReadyClient({
    del: async () => {
      throw new Error("connection reset");
    },
  });

  await assert.doesNotReject(invalidateUserCache("user-1", client));
});

test("all cache functions are safe no-ops when Redis is not configured (client is null)", async () => {
  await assert.doesNotReject(async () => {
    const result = await getCached(HOLDINGS, "user-1", null);
    assert.equal(result, null);

    await setCached(HOLDINGS, "user-1", [], null);
    await invalidateUserCache("user-1", null);
  });
});

test("all cache functions are safe no-ops when the client exists but isn't ready", async () => {
  const notReadyClient = { isReady: false, get: async () => "should not be called" };

  const result = await getCached(HOLDINGS, "user-1", notReadyClient);

  assert.equal(result, null);
});

test("readThrough serves a hit without touching the database loader", async () => {
  let loaderCalls = 0;
  const client = fakeReadyClient({ get: async () => JSON.stringify([{ name: "INFY" }]) });

  const result = await readThrough(HOLDINGS, "user-1", async () => {
    loaderCalls += 1;
    return [];
  }, client);

  assert.deepEqual(result, [{ name: "INFY" }]);
  assert.equal(loaderCalls, 0);
});

test("readThrough loads from the database on a miss and caches the result", async () => {
  const store = new Map();
  const client = fakeReadyClient({
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      store.set(key, value);
      return "OK";
    },
  });

  let loaderCalls = 0;
  const loader = async () => {
    loaderCalls += 1;
    return [{ name: "TCS", qty: 1 }];
  };

  const first = await readThrough(HOLDINGS, "user-1", loader, client);
  const second = await readThrough(HOLDINGS, "user-1", loader, client);

  assert.deepEqual(first, [{ name: "TCS", qty: 1 }]);
  assert.deepEqual(second, first);
  assert.equal(loaderCalls, 1); // second read was a cache hit
});

test("readThrough still returns database data when Redis is down", async () => {
  const client = fakeReadyClient({
    get: async () => {
      throw new Error("ECONNREFUSED");
    },
    set: async () => {
      throw new Error("ECONNREFUSED");
    },
  });

  const result = await readThrough(HOLDINGS, "user-1", async () => [{ name: "HUL" }], client);

  assert.deepEqual(result, [{ name: "HUL" }]);
});

test("createRedisClient registers an error listener before connecting, and survives a failed connect", async () => {
  const events = [];
  const fakeClient = {
    on: (event) => events.push(`on:${event}`),
    connect: () => {
      events.push("connect");
      return Promise.reject(new Error("ECONNREFUSED"));
    },
  };
  let receivedOptions;

  const created = createRedisClient("redis://example:6379", (options) => {
    receivedOptions = options;
    return fakeClient;
  });

  // Let the rejected connect() settle - it must be caught, not crash.
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(created, fakeClient);
  assert.deepEqual(receivedOptions, { url: "redis://example:6379" });
  assert.deepEqual(events, ["on:error", "connect"]);
});
