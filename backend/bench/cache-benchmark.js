// Reproducible benchmark: how many MongoDB reads does the Redis cache save,
// and what does it do to latency?
//
//   REDIS_URL=redis://localhost:6379 node bench/cache-benchmark.js
//   node bench/cache-benchmark.js --users 50 --loads 20 --trade-every 5
//
// Method (same workload twice - cache OFF, then cache ON):
//   * Fresh in-memory MongoDB replica set + the real Express app on a real
//     HTTP port, called with fetch() like a browser would.
//   * N users sign up and make a few seed buys (not measured).
//   * Measured phase: every user runs `loads` dashboard page loads. One page
//     load = the 4 parallel GETs the dashboard really sends
//     (GeneralContext.fetchAllData): /auth/me, /allHoldings, /allOrders,
//     /dashboardSummary. Every `tradeEvery` loads the user places a buy,
//     which invalidates their cache. All users run concurrently ("peak").
//   * MongoDB reads are COUNTED, not estimated: the driver's command
//     monitoring emits an event for every command sent to the server.
//   * The workload is seeded (deterministic symbols/quantities), so read
//     counts are reproducible run to run; latency varies with the machine,
//     so each mode runs `--repeats` times and the median is reported.
//
// Without REDIS_URL only the cache-OFF baseline runs (useful to check the
// script); the CI "benchmark" job provides a real Redis service.
import { createServer } from "http";
import os from "os";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import mongoose from "mongoose";
import { createClient } from "redis";

// "test" makes every rate limiter skip (auth per-IP, orders/analytics per-user).
// The measured page-load GETs are not rate-limited anyway; only the trades
// would add one rate-limit counter write each, which is not a read.
process.env.NODE_ENV = "test";
process.env.TOKEN_KEY = process.env.TOKEN_KEY || "benchmark-token-key";
const REDIS_URL = process.env.REDIS_URL;
// The benchmark wires Redis itself via configureCache. Set (not delete) to
// "" so app.js's dotenv can't load a REDIS_URL from a developer's .env and
// silently point the benchmark at their real Redis.
process.env.REDIS_URL = "";

const { default: app } = await import("../app.js");
const { configureCache, cacheStats, resetCacheStats } = await import("../utils/cache.js");
const { SYMBOLS } = await import("../utils/marketPrice.js");

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => {
    if (arg.startsWith("--")) pairs.push([arg.slice(2), all[i + 1]]);
    return pairs;
  }, [])
);
const config = {
  users: Number(args.users ?? 50),
  loads: Number(args.loads ?? 20),
  tradeEvery: Number(args["trade-every"] ?? 5),
  seedBuys: Number(args["seed-buys"] ?? 3),
  repeats: Number(args.repeats ?? 3),
  seed: Number(args.seed ?? 42),
};

// Deterministic PRNG (mulberry32) so every run makes the same trades.
const prng = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const READ_COMMANDS = new Set(["find", "aggregate", "count", "countDocuments", "distinct", "getMore"]);
const WRITE_COMMANDS = new Set(["insert", "update", "delete", "findAndModify"]);
const counters = { reads: 0, writes: 0, readsByCollection: {} };
const resetCounters = () => {
  counters.reads = 0;
  counters.writes = 0;
  counters.readsByCollection = {};
};

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

const startStack = async () => {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri(), { monitorCommands: true });
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));

  mongoose.connection.getClient().on("commandStarted", (event) => {
    if (READ_COMMANDS.has(event.commandName)) {
      counters.reads += 1;
      const collection = event.command[event.commandName];
      counters.readsByCollection[collection] = (counters.readsByCollection[collection] ?? 0) + 1;
    } else if (WRITE_COMMANDS.has(event.commandName)) {
      counters.writes += 1;
    }
  });

  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  return { replSet, server, baseUrl: `http://127.0.0.1:${server.address().port}` };
};

const call = async (baseUrl, method, route, token, body, timings) => {
  const started = performance.now();
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (timings) (timings[route] ??= []).push(performance.now() - started);
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
};

const setUpUsers = async (baseUrl, random) => {
  const users = [];
  for (let i = 0; i < config.users; i++) {
    const signup = await call(baseUrl, "POST", "/auth/signup", null, {
      email: `bench${i}@example.com`,
      username: `bench${i}`,
      password: "benchpass1",
    });
    const { token } = await call(baseUrl, "POST", "/auth/exchange", null, { code: signup.loginCode });
    for (let b = 0; b < config.seedBuys; b++) {
      await call(baseUrl, "POST", "/newOrder", token, {
        name: SYMBOLS[Math.floor(random() * SYMBOLS.length)],
        qty: 1 + Math.floor(random() * 3),
      });
    }
    users.push(token);
  }
  return users;
};

const PAGE_LOAD = ["/auth/me", "/allHoldings", "/allOrders", "/dashboardSummary"];

const runWorkload = async (baseUrl, users, random) => {
  // Pre-draw every user's trades so concurrency can't change the sequence.
  const plans = users.map(() =>
    Array.from({ length: config.loads }, () => ({
      name: SYMBOLS[Math.floor(random() * SYMBOLS.length)],
      qty: 1 + Math.floor(random() * 3),
    }))
  );

  const timings = {};
  let pageLoads = 0;
  let trades = 0;
  const started = performance.now();

  await Promise.all(
    users.map(async (token, u) => {
      for (let load = 1; load <= config.loads; load++) {
        await Promise.all(PAGE_LOAD.map((route) => call(baseUrl, "GET", route, token, null, timings)));
        pageLoads += 1;
        if (load % config.tradeEvery === 0) {
          await call(baseUrl, "POST", "/newOrder", token, plans[u][load - 1], timings);
          trades += 1;
        }
      }
    })
  );

  return { timings, pageLoads, trades, wallMs: performance.now() - started };
};

const runMode = async (mode, redisClient) => {
  const stack = await startStack();
  try {
    configureCache(null); // seeding never uses the cache
    const random = prng(config.seed);
    const users = await setUpUsers(stack.baseUrl, random);

    if (redisClient) {
      await redisClient.flushDb();
      configureCache(redisClient);
    }
    resetCounters();
    resetCacheStats();

    const result = await runWorkload(stack.baseUrl, users, random);
    const totalRequests = Object.values(result.timings).reduce((n, list) => n + list.length, 0);

    return {
      mode,
      pageLoads: result.pageLoads,
      trades: result.trades,
      requests: totalRequests,
      mongoReads: counters.reads,
      mongoWrites: counters.writes,
      // Copy, not the live object: the next repeat's (unmeasured) seeding
      // would otherwise keep incrementing this run's breakdown.
      readsByCollection: { ...counters.readsByCollection },
      readsPerPageLoad: round(counters.reads / result.pageLoads),
      cache: redisClient ? { ...cacheStats, hitRate: round(cacheStats.hits / Math.max(1, cacheStats.hits + cacheStats.misses), 4) } : null,
      throughputRps: round(totalRequests / (result.wallMs / 1000), 1),
      latencyMs: Object.fromEntries(
        Object.entries(result.timings).map(([route, list]) => {
          const sorted = [...list].sort((a, b) => a - b);
          return [route, { p50: round(percentile(sorted, 50)), p95: round(percentile(sorted, 95)), p99: round(percentile(sorted, 99)) }];
        })
      ),
    };
  } finally {
    configureCache(null);
    await mongoose.disconnect();
    await new Promise((resolve) => stack.server.close(resolve));
    await stack.replSet.stop();
  }
};

const summarize = (runs) => {
  const first = runs[0];
  const pick = (fn) => median(runs.map(fn));
  // Report the run with the median read count (and the range), not just
  // the first run. With the cache OFF every repeat reads exactly the same;
  // with it ON the 4 parallel GETs of a page load race on a cold cache, so
  // the count varies slightly with timing.
  const medianRun = [...runs].sort((a, b) => a.mongoReads - b.mongoReads)[Math.floor(runs.length / 2)];
  const reads = runs.map((r) => r.mongoReads);
  return {
    ...medianRun,
    mongoReadsAllRepeats: reads,
    mongoReadsRange: [Math.min(...reads), Math.max(...reads)],
    readCountsIdenticalAcrossRepeats: runs.every((r) => r.mongoReads === first.mongoReads),
    throughputRps: pick((r) => r.throughputRps),
    latencyMs: Object.fromEntries(
      Object.keys(first.latencyMs).map((route) => [
        route,
        {
          p50: pick((r) => r.latencyMs[route].p50),
          p95: pick((r) => r.latencyMs[route].p95),
          p99: pick((r) => r.latencyMs[route].p99),
        },
      ])
    ),
  };
};

const main = async () => {
  console.log("Benchmark config:", config);

  const offRuns = [];
  for (let i = 0; i < config.repeats; i++) offRuns.push(await runMode("cache-off", null));
  const off = summarize(offRuns);

  let on = null;
  let redisVersion = null;
  if (REDIS_URL) {
    const redisClient = createClient({ url: REDIS_URL });
    await redisClient.connect();
    redisVersion = (await redisClient.info("server")).match(/redis_version:(\S+)/)?.[1] ?? null;
    const onRuns = [];
    for (let i = 0; i < config.repeats; i++) onRuns.push(await runMode("cache-on", redisClient));
    on = summarize(onRuns);
    await redisClient.quit();
  } else {
    console.warn("REDIS_URL not set - only the cache-OFF baseline was measured.");
  }

  const results = {
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: `${os.type()} ${os.release()} (${os.arch()})`,
      cpu: os.cpus()[0]?.model,
      cpus: os.cpus().length,
      mongodb: "mongodb-memory-server (single-node replica set)",
      redis: redisVersion,
      ci: Boolean(process.env.CI),
    },
    config,
    cacheOff: off,
    cacheOn: on,
    comparison: on
      ? {
          mongoReadsSaved: off.mongoReads - on.mongoReads,
          mongoReadReductionPercent: round(((off.mongoReads - on.mongoReads) / off.mongoReads) * 100, 1),
          // Best and worst repeat: most ON reads -> lowest reduction.
          reductionRangePercent: [
            round(((off.mongoReads - on.mongoReadsRange[1]) / off.mongoReads) * 100, 1),
            round(((off.mongoReads - on.mongoReadsRange[0]) / off.mongoReads) * 100, 1),
          ],
          readsPerPageLoad: { off: off.readsPerPageLoad, on: on.readsPerPageLoad },
          cacheHitRate: on.cache.hitRate,
        }
      : null,
  };

  const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "results");
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = results.generatedAt.replace(/[:.]/g, "-");
  fs.writeFileSync(path.join(outDir, `cache-benchmark-${stamp}.json`), JSON.stringify(results, null, 2));

  const md = toMarkdown(results);
  fs.writeFileSync(path.join(outDir, `cache-benchmark-${stamp}.md`), md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log(md);
};

const toMarkdown = ({ generatedAt, environment, config: c, cacheOff, cacheOn, comparison }) => {
  const latencyRows = Object.keys(cacheOff.latencyMs)
    .map((route) => {
      const off = cacheOff.latencyMs[route];
      const on = cacheOn?.latencyMs[route];
      return `| ${route} | ${off.p50} / ${off.p95} | ${on ? `${on.p50} / ${on.p95}` : "-"} |`;
    })
    .join("\n");

  return `## AlphaTrade Redis cache benchmark

Generated ${generatedAt} · Node ${environment.node} · ${environment.platform} · ${environment.cpus}x ${environment.cpu} · Redis ${environment.redis ?? "n/a"}

**Workload:** ${c.users} concurrent users × ${c.loads} dashboard page loads (4 parallel GETs each), one buy every ${c.tradeEvery} loads, seed ${c.seed}, ${c.repeats} repeats (median latency).

| Metric | Cache OFF | Cache ON |
|---|---|---|
| MongoDB reads (counted, median run) | ${cacheOff.mongoReads} | ${cacheOn?.mongoReads ?? "-"} |
| Reads in each repeat | ${cacheOff.mongoReadsAllRepeats.join(", ")} | ${cacheOn?.mongoReadsAllRepeats.join(", ") ?? "-"} |
| Reads per page load | ${cacheOff.readsPerPageLoad} | ${cacheOn?.readsPerPageLoad ?? "-"} |
| Cache hit rate | - | ${cacheOn ? `${round(cacheOn.cache.hitRate * 100, 1)}%` : "-"} |
| Throughput (req/s) | ${cacheOff.throughputRps} | ${cacheOn?.throughputRps ?? "-"} |
| Read counts identical across repeats | ${cacheOff.readCountsIdenticalAcrossRepeats} | ${cacheOn?.readCountsIdenticalAcrossRepeats ?? "-"} |

${comparison ? `**MongoDB read reduction: ${comparison.mongoReadReductionPercent}%** (${comparison.mongoReadsSaved} fewer reads; median runs). Range across repeats: ${comparison.reductionRangePercent[0]}%–${comparison.reductionRangePercent[1]}%.` : "_Cache-ON not measured (no REDIS_URL)._"}

Rate limiting is skipped during the benchmark (NODE_ENV=test). The measured page-load GETs are not rate-limited in production either; each trade would add one rate-limit counter write, which is not a read.

Reads by collection - OFF: \`${JSON.stringify(cacheOff.readsByCollection)}\`${cacheOn ? ` · ON: \`${JSON.stringify(cacheOn.readsByCollection)}\`` : ""}

| Endpoint | OFF p50 / p95 (ms) | ON p50 / p95 (ms) |
|---|---|---|
${latencyRows}
`;
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
