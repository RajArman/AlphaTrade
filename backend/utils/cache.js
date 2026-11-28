import { createClient } from "redis";

// Redis is an optional performance optimization - MongoDB remains the
// source of truth everywhere. If REDIS_URL isn't set, `client` stays null
// and every function below is a safe no-op: reads always miss, writes and
// invalidations do nothing. No Redis server is required to run the app or
// its tests.
//
// What is cached: per-user data that ONLY changes when that user trades -
// their holdings and their order history. Both are invalidated together,
// after a trade's transaction commits. Prices are never cached here: live
// prices are applied on top of cached holdings at response time, so the
// cache stays valid while the market moves.
export const CACHE_TTL_SECONDS = 60;

export const CACHE_NAMESPACES = Object.freeze({
  HOLDINGS: "holdings",
  ORDERS: "orders",
});

// Counters the benchmark reads to report hit rate. Cheap integers - safe
// to keep on in production.
export const cacheStats = { hits: 0, misses: 0, errors: 0 };

export const resetCacheStats = () => {
  cacheStats.hits = 0;
  cacheStats.misses = 0;
  cacheStats.errors = 0;
};

export const createRedisClient = (url, createClientFn = createClient) => {
  const redisClient = createClientFn({ url });

  // node-redis emits 'error' on connection problems, and an unhandled
  // 'error' event crashes the Node process - this listener is what keeps a
  // Redis outage from ever taking the app down. Every call below also has
  // its own try/catch, so this is a backstop, not the only guard.
  let lastLoggedError = null;
  redisClient.on("error", (err) => {
    if (lastLoggedError !== err.message) {
      console.error("Redis client error - caching disabled until recovered:", err.message);
      lastLoggedError = err.message;
    }
  });

  redisClient.connect().catch((err) => {
    console.error("Redis initial connection failed - caching disabled:", err.message);
  });

  return redisClient;
};

let client = process.env.REDIS_URL ? createRedisClient(process.env.REDIS_URL) : null;

// Dependency-injection point: the benchmark passes a real Redis client and
// integration tests pass an in-memory fake, without touching env vars.
export const configureCache = (redisClient) => {
  client = redisClient;
};

export const getCacheClient = () => client;

export const closeCache = async () => {
  if (client?.isOpen) {
    await client.quit();
  }
  client = null;
};

export const buildCacheKey = (namespace, userId) => `${namespace}:${userId}`;

const isUsable = (redisClient) => Boolean(redisClient && redisClient.isReady);

export const getCached = async (namespace, userId, redisClient = client) => {
  if (!isUsable(redisClient)) {
    return null;
  }

  try {
    const cached = await redisClient.get(buildCacheKey(namespace, userId));
    if (cached) {
      cacheStats.hits += 1;
      return JSON.parse(cached);
    }
    cacheStats.misses += 1;
    return null;
  } catch (err) {
    cacheStats.errors += 1;
    console.error("Redis GET failed, falling back to MongoDB:", err.message);
    return null;
  }
};

export const setCached = async (namespace, userId, data, redisClient = client) => {
  if (!isUsable(redisClient)) {
    return;
  }

  try {
    await redisClient.set(buildCacheKey(namespace, userId), JSON.stringify(data), {
      expiration: { type: "EX", value: CACHE_TTL_SECONDS },
    });
  } catch (err) {
    cacheStats.errors += 1;
    console.error("Redis SET failed, continuing without caching this response:", err.message);
  }
};

// One DEL round trip removes every cached view of this user's data.
export const invalidateUserCache = async (userId, redisClient = client) => {
  if (!isUsable(redisClient)) {
    return;
  }

  try {
    await redisClient.del(
      Object.values(CACHE_NAMESPACES).map((namespace) => buildCacheKey(namespace, userId))
    );
  } catch (err) {
    cacheStats.errors += 1;
    console.error("Redis DEL failed, cached data may be stale until TTL expiry:", err.message);
  }
};

// Read-through helper used by the routes: return the cached value, or run
// `loadFromDb`, cache its result, and return it.
export const readThrough = async (namespace, userId, loadFromDb, redisClient = client) => {
  const cached = await getCached(namespace, userId, redisClient);
  if (cached) {
    return cached;
  }

  const fresh = await loadFromDb();
  await setCached(namespace, userId, fresh, redisClient);
  return fresh;
};
