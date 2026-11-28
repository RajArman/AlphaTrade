import { describe, test, expect, afterEach } from "vitest";
import { createServer } from "http";
import { io as connectClient } from "socket.io-client";
import app from "../app.js";
import { attachRealtime } from "../realtime.js";
import { priceFeed, SYMBOLS } from "../utils/marketPrice.js";

// Real Socket.IO server + real client over a real TCP port.

let cleanup = [];

afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

const startServer = async (options = {}) => {
  const httpServer = createServer(app);
  const realtime = attachRealtime(httpServer, { corsOrigins: ["http://localhost:5173"], ...options });
  await new Promise((resolve) => httpServer.listen(0, resolve));
  cleanup.push(() => new Promise((resolve) => {
    realtime.stop();
    httpServer.close(resolve);
  }));
  return `http://localhost:${httpServer.address().port}`;
};

const connect = (url) => {
  const socket = connectClient(url, { transports: ["websocket"], reconnection: false });
  cleanup.push(() => socket.close());
  return socket;
};

const nextUpdate = (socket) => new Promise((resolve) => socket.once("priceUpdate", resolve));

describe("Socket.IO price stream", () => {
  test("a new client receives a full price snapshot immediately on connect", async () => {
    const fixedNow = Date.UTC(2026, 10, 28, 10, 0, 0);
    const url = await startServer({ now: () => fixedNow, intervalMs: 60_000 });

    const snapshot = await nextUpdate(connect(url));

    expect(snapshot.prices.map((p) => p.symbol).sort()).toEqual([...SYMBOLS].sort());
    // Same numbers the trade engine fills at - stream and execution agree.
    for (const { symbol, price } of snapshot.prices) {
      expect(price).toBe(priceFeed.getPrice(symbol, fixedNow));
    }
  });

  test("one shared interval broadcasts each tick to every connected client", async () => {
    let fakeNow = Date.UTC(2026, 10, 28, 10, 0, 0);
    const url = await startServer({ now: () => fakeNow, intervalMs: 50 });

    const clients = [connect(url), connect(url), connect(url)];
    await Promise.all(clients.map(nextUpdate)); // initial snapshots

    fakeNow += 3000; // next tick
    const updates = await Promise.all(clients.map(nextUpdate));

    const ticks = new Set(updates.map((u) => u.tick));
    expect(ticks.size).toBe(1); // everyone got the same tick
    expect(updates[0].prices).toEqual(updates[1].prices);
  });

  test("snapshots carry a tick number so clients can order them", async () => {
    let fakeNow = Date.UTC(2026, 10, 28, 10, 0, 0);
    const url = await startServer({ now: () => fakeNow, intervalMs: 50 });
    const socket = connect(url);

    const first = await nextUpdate(socket);
    fakeNow += 6000;
    let later = await nextUpdate(socket);
    while (later.tick === first.tick) later = await nextUpdate(socket);

    expect(later.tick).toBe(first.tick + 2);
  });
});
