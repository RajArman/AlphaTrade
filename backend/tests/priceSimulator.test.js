import test from "node:test";
import assert from "node:assert/strict";

import {
  SIMULATED_SYMBOLS,
  SYMBOLS,
  TICK_MS,
  MAX_SLIPPAGE_PERCENT,
  getTick,
  priceAtTick,
  getAllPricesAt,
  priceFeed,
  isKnownSymbol,
  exceedsSlippage,
  UnknownSymbolError,
} from "../utils/marketPrice.js";
import { buildPriceSnapshot } from "../utils/priceSimulator.js";

const T0 = Date.UTC(2026, 10, 28, 9, 15, 0); // a fixed instant

test("the same symbol at the same moment always has the same price (any server instance agrees)", () => {
  for (const symbol of SYMBOLS) {
    assert.equal(priceFeed.getPrice(symbol, T0), priceFeed.getPrice(symbol, T0));
  }
});

test("every instant inside one 3-second tick shares one price; the next tick can differ", () => {
  const tickStart = getTick(T0) * TICK_MS;
  const inside = [tickStart, tickStart + 1000, tickStart + TICK_MS - 1];

  for (const symbol of SYMBOLS) {
    const prices = inside.map((at) => priceFeed.getPrice(symbol, at));
    assert.equal(new Set(prices).size, 1);
  }

  const changed = SYMBOLS.filter(
    (symbol) => priceFeed.getPrice(symbol, tickStart) !== priceFeed.getPrice(symbol, tickStart + TICK_MS)
  );
  assert.ok(changed.length > 0, "prices should move between ticks");
});

test("prices stay within +/-7% of each symbol's base price over a simulated week", () => {
  const startTick = getTick(T0);
  const weekOfTicks = (7 * 24 * 60 * 60 * 1000) / TICK_MS;

  for (const { symbol, basePrice } of SIMULATED_SYMBOLS) {
    for (let tick = startTick; tick < startTick + weekOfTicks; tick += 97) {
      const price = priceAtTick(symbol, tick);
      assert.ok(price >= basePrice * 0.93 && price <= basePrice * 1.07, `${symbol} at ${tick}: ${price}`);
    }
  }
});

test("price moves between consecutive ticks are small (<= 0.6%), like a real ticker", () => {
  const startTick = getTick(T0);

  for (const symbol of SYMBOLS) {
    for (let tick = startTick; tick < startTick + 2000; tick++) {
      const a = priceAtTick(symbol, tick);
      const b = priceAtTick(symbol, tick + 1);
      assert.ok(Math.abs(b - a) / a <= 0.006, `${symbol} jumped ${a} -> ${b}`);
    }
  }
});

test("prices are always positive and rounded to at most 2 decimal places (paise)", () => {
  for (const { symbol, price } of getAllPricesAt(T0)) {
    assert.ok(price > 0, symbol);
    assert.equal(Math.round(price * 100) / 100, price);
  }
});

test("symbols move independently (not all in lockstep)", () => {
  const tick = getTick(T0);
  const relative = SIMULATED_SYMBOLS.map(
    ({ symbol, basePrice }) => Math.round((priceAtTick(symbol, tick) / basePrice) * 1000)
  );
  assert.ok(new Set(relative).size > 1);
});

test("unknown symbols are rejected rather than priced", () => {
  assert.equal(isKnownSymbol("INFY"), true);
  assert.equal(isKnownSymbol("GOOGL"), false);
  assert.throws(() => priceFeed.getPrice("GOOGL", T0), UnknownSymbolError);
});

test("slippage check: within 2% passes, beyond 2% (either direction) is refused", () => {
  assert.equal(MAX_SLIPPAGE_PERCENT, 2);
  assert.equal(exceedsSlippage(100, 101.99), false);
  assert.equal(exceedsSlippage(100, 98.01), false);
  assert.equal(exceedsSlippage(100, 102.5), true);
  assert.equal(exceedsSlippage(100, 97), true);
  assert.equal(exceedsSlippage(0.01, 2000), true); // the old "buy at 1 paisa" exploit
});

test("buildPriceSnapshot carries every symbol once, plus the tick for ordering", () => {
  const snapshot = buildPriceSnapshot(T0);

  assert.equal(snapshot.tick, getTick(T0));
  assert.equal(snapshot.tickMs, TICK_MS);
  assert.equal(snapshot.asOf, new Date(T0).toISOString());
  assert.deepEqual(
    snapshot.prices.map((p) => p.symbol).sort(),
    SIMULATED_SYMBOLS.map((s) => s.symbol).sort()
  );
  snapshot.prices.forEach(({ symbol, price }) => {
    assert.equal(price, priceFeed.getPrice(symbol, T0));
  });
});
