import test from "node:test";
import assert from "node:assert/strict";

import { roundMoney } from "../utils/money.js";
import { calculateTotalCost, calculateWeightedAverage } from "../utils/tradeMath.js";
import { calculatePortfolioTotals } from "../utils/portfolioMath.js";

test("roundMoney rounds to 2 decimal places, including the classic 0.1 + 0.2 case", () => {
  assert.equal(0.1 + 0.2 === 0.3, false); // why this module exists
  assert.equal(roundMoney(0.1 + 0.2), 0.3);
  assert.equal(roundMoney(1555.456), 1555.46);
  assert.equal(roundMoney(1555.454), 1555.45);
});

test("roundMoney handles values whose binary form sits just below the half-paisa", () => {
  // 1.005 is stored as 1.00499999999999989... - naive Math.round gives 1.
  assert.equal(roundMoney(1.005), 1.01);
});

test("roundMoney handles negative values (losses) symmetrically enough for display", () => {
  assert.equal(roundMoney(-12.344), -12.34);
  assert.equal(roundMoney(-0.1 - 0.2), -0.3);
});

test("order value is rounded to paise", () => {
  assert.equal(calculateTotalCost(3, 116.83), 350.49);
  assert.equal(calculateTotalCost(7, 0.1), 0.7);
});

test("weighted average buy price is rounded to paise", () => {
  // (1*100 + 2*101) / 3 = 100.6666...
  assert.equal(calculateWeightedAverage(1, 100, 2, 101).avg, 100.67);
});

test("portfolio totals have no floating-point residue", () => {
  const holdings = [
    { qty: 3, avg: 0.1, price: 0.2 },
    { qty: 3, avg: 0.2, price: 0.1 },
  ];
  const totals = calculatePortfolioTotals(holdings);

  assert.equal(totals.totalInvested, 0.9);
  assert.equal(totals.totalCurrentValue, 0.9);
  assert.equal(totals.totalProfitLoss, 0);
});
