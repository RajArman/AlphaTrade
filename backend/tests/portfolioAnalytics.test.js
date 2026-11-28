import test from "node:test";
import assert from "node:assert/strict";

import {
  calculateAllocation,
  replayRealisedPnL,
  calculatePerformance,
} from "../utils/portfolioAnalytics.js";

// Orders are given newest-first (as /allOrders and the cache return them)
// unless a test says otherwise; the replay must sort them itself.
const order = (name, mode, qty, price, second, id = `${second}`.padStart(24, "0")) => ({
  _id: id,
  name,
  mode,
  qty,
  price,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
});

const holding = (name, qty, avg, price) => ({ name, qty, avg, price });

// --- Allocation ---

test("calculateAllocation splits the account into holdings and cash at the given prices", () => {
  const result = calculateAllocation([holding("INFY", 10, 100, 150), holding("TCS", 5, 200, 100)], 7500);

  assert.equal(result.holdingsValue, 2000); // 1500 + 500
  assert.equal(result.totalAccountValue, 9500);
  assert.equal(result.cash, 7500);
  assert.equal(result.cashPercent, 78.95);
});

test("calculateAllocation weights each holding against the portfolio and the whole account", () => {
  const { allocations } = calculateAllocation([holding("INFY", 10, 100, 150), holding("TCS", 5, 200, 100)], 7500);

  const infy = allocations.find((a) => a.name === "INFY");
  assert.equal(infy.currentValue, 1500);
  assert.equal(infy.portfolioPercent, 75);
  assert.equal(infy.accountPercent, 15.79);
});

test("calculateAllocation lists the largest position first, ties broken by name", () => {
  const { allocations } = calculateAllocation(
    [holding("WIPRO", 1, 1, 100), holding("TCS", 1, 1, 300), holding("INFY", 1, 1, 100)],
    0
  );

  assert.deepEqual(allocations.map((a) => a.name), ["TCS", "INFY", "WIPRO"]);
});

test("calculateAllocation for an all-cash account is 100% cash with no division by zero", () => {
  const result = calculateAllocation([], 100000);

  assert.deepEqual(result.allocations, []);
  assert.equal(result.holdingsValue, 0);
  assert.equal(result.cashPercent, 100);
});

test("calculateAllocation for an empty account returns zeros, not NaN", () => {
  const result = calculateAllocation([holding("INFY", 1, 10, 0)], 0);

  assert.equal(result.cashPercent, 0);
  assert.equal(result.allocations[0].portfolioPercent, 0);
  assert.equal(result.allocations[0].accountPercent, 0);
});

// --- Realised P&L replay ---

test("replayRealisedPnL realises (sell price - average cost) x quantity sold", () => {
  const stats = replayRealisedPnL([order("INFY", "SELL", 4, 130, 2), order("INFY", "BUY", 10, 100, 1)]);

  assert.equal(stats.get("INFY").realised, 120);
});

test("replayRealisedPnL uses the weighted average across multiple buys", () => {
  const stats = replayRealisedPnL([
    order("INFY", "BUY", 10, 100, 1),
    order("INFY", "BUY", 10, 200, 2), // avg 150
    order("INFY", "SELL", 5, 140, 3), // 5 x (140 - 150)
  ]);

  assert.equal(stats.get("INFY").realised, -50);
});

test("replayRealisedPnL sorts history oldest-first, so a newest-first input gives the same answer", () => {
  const history = [order("INFY", "BUY", 10, 100, 1), order("INFY", "SELL", 10, 110, 2), order("INFY", "BUY", 10, 200, 3)];

  assert.equal(replayRealisedPnL([...history].reverse()).get("INFY").realised, 100);
  assert.equal(replayRealisedPnL(history).get("INFY").realised, 100);
});

test("replayRealisedPnL breaks a same-millisecond tie by _id", () => {
  const sameInstant = (mode, qty, price, id) => ({ ...order("INFY", mode, qty, price, 1), _id: id });

  const stats = replayRealisedPnL([
    sameInstant("SELL", 10, 120, "000000000000000000000002"),
    sameInstant("BUY", 10, 100, "000000000000000000000001"),
  ]);

  assert.equal(stats.get("INFY").realised, 200);
  assert.equal(stats.get("INFY").unmatchedSellQty, 0);
});

test("replayRealisedPnL starts a fresh average after a position is fully closed", () => {
  const stats = replayRealisedPnL([
    order("INFY", "BUY", 10, 100, 1),
    order("INFY", "SELL", 10, 100, 2), // closed at break-even
    order("INFY", "BUY", 10, 300, 3), // new position, avg 300 (not 200)
    order("INFY", "SELL", 10, 310, 4),
  ]);

  assert.equal(stats.get("INFY").realised, 100);
});

test("replayRealisedPnL reports a sell larger than the replayed position as unmatched instead of guessing", () => {
  const stats = replayRealisedPnL([order("INFY", "BUY", 5, 100, 1), order("INFY", "SELL", 8, 120, 2)]);

  assert.equal(stats.get("INFY").realised, 100); // only the 5 matched shares
  assert.equal(stats.get("INFY").unmatchedSellQty, 3);
});

test("replayRealisedPnL keeps symbols independent and counts buys and sells", () => {
  const stats = replayRealisedPnL([
    order("INFY", "BUY", 10, 100, 1),
    order("TCS", "BUY", 2, 1000, 2),
    order("INFY", "SELL", 10, 90, 3),
  ]);

  assert.equal(stats.get("INFY").realised, -100);
  assert.equal(stats.get("TCS").realised, 0);
  assert.deepEqual([stats.get("INFY").buys, stats.get("INFY").sells], [1, 1]);
});

// --- Performance ---

test("calculatePerformance: total return = account value - opening balance, and equals realised + unrealised", () => {
  // Opening 100000. Buy 10 INFY @100 (-1000), sell 4 @130 (+520) -> cash 99520.
  // 6 INFY left, avg 100, live 150 -> value 900, unrealised 300. Realised 120.
  const result = calculatePerformance({
    orders: [order("INFY", "SELL", 4, 130, 2), order("INFY", "BUY", 10, 100, 1)],
    holdings: [holding("INFY", 6, 100, 150)],
    cash: 99520,
    openingBalance: 100000,
  });

  assert.equal(result.totalAccountValue, 100420);
  assert.equal(result.totalReturn, 420);
  assert.equal(result.totalReturnPercent, 0.42);
  assert.equal(result.realisedPnL, 120);
  assert.equal(result.unrealisedPnL, 300);
  assert.equal(result.realisedPnL + result.unrealisedPnL, result.totalReturn);
  assert.equal(result.investedValue, 600);
  assert.equal(result.holdingsValue, 900);
});

test("calculatePerformance gives a per-symbol breakdown including fully closed positions", () => {
  const result = calculatePerformance({
    orders: [order("INFY", "BUY", 10, 100, 1), order("TCS", "BUY", 1, 500, 2), order("TCS", "SELL", 1, 450, 3)],
    holdings: [holding("INFY", 10, 100, 110)],
    cash: 98950,
    openingBalance: 100000,
  });

  assert.deepEqual(result.bySymbol, [
    { name: "INFY", qtyHeld: 10, realisedPnL: 0, unrealisedPnL: 100, buys: 1, sells: 0 },
    { name: "TCS", qtyHeld: 0, realisedPnL: -50, unrealisedPnL: 0, buys: 1, sells: 1 },
  ]);
  assert.equal(result.tradeCount, 3);
  assert.equal(result.unmatchedSellQty, 0);
});

test("calculatePerformance for a brand-new account is all zeros", () => {
  const result = calculatePerformance({ orders: [], holdings: [], cash: 100000, openingBalance: 100000 });

  assert.equal(result.totalReturn, 0);
  assert.equal(result.totalReturnPercent, 0);
  assert.equal(result.realisedPnL, 0);
  assert.equal(result.unrealisedPnL, 0);
  assert.deepEqual(result.bySymbol, []);
});

test("calculatePerformance with a zero opening balance doesn't divide by zero", () => {
  const result = calculatePerformance({ orders: [], holdings: [], cash: 0, openingBalance: 0 });

  assert.equal(result.totalReturnPercent, 0);
});
