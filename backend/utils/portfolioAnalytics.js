// Pure portfolio analytics behind GET /portfolio/allocation and
// GET /portfolio/performance. No database access here: the routes load the
// user's holdings (already re-valued at live prices), order history and
// cash balance, and these functions do the math. That keeps them unit-
// testable with plain arrays.
import { roundMoney } from "./money.js";
import { calculateHoldingMetrics, calculatePortfolioTotals } from "./portfolioMath.js";
import { calculateWeightedAverage } from "./tradeMath.js";

const percentOf = (part, whole) => (whole > 0 ? roundMoney((part / whole) * 100) : 0);

// Where the account's money is right now: each holding's share of the
// stock portfolio and of the whole account (stocks + cash).
// Percentages are rounded to 2 dp each, so they can sum to 99.99/100.01.
export const calculateAllocation = (holdings, cash) => {
  const valued = holdings.map((holding) => ({
    name: holding.name,
    qty: holding.qty,
    price: holding.price,
    currentValue: calculateHoldingMetrics(holding.qty, holding.avg, holding.price).currentValue,
  }));

  const holdingsValue = roundMoney(valued.reduce((sum, h) => sum + h.currentValue, 0));
  const totalAccountValue = roundMoney(cash + holdingsValue);

  const allocations = valued
    .map((h) => ({
      ...h,
      portfolioPercent: percentOf(h.currentValue, holdingsValue),
      accountPercent: percentOf(h.currentValue, totalAccountValue),
    }))
    // Largest position first; name as a tie-break keeps the order stable.
    .sort((a, b) => b.currentValue - a.currentValue || a.name.localeCompare(b.name));

  return {
    cash,
    holdingsValue,
    totalAccountValue,
    cashPercent: percentOf(cash, totalAccountValue),
    allocations,
  };
};

// Oldest first. createdAt can tie within a millisecond, so _id (an
// ObjectId: timestamp + counter, increasing) breaks ties. Works for both
// lean MongoDB documents and their JSON copies from the Redis cache.
const chronological = (orders) =>
  [...orders].sort(
    (a, b) =>
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() ||
      String(a._id).localeCompare(String(b._id))
  );

// Realised P&L by replaying the order history with the SAME weighted-
// average rule the buy path uses to maintain holdings (tradeMath.js):
//   BUY  -> new average cost of the position
//   SELL -> realised += soldQty x (sellPrice - averageCost); average unchanged
// A sell larger than the replayed position (only possible with legacy data
// written before the server enforced holdings) realises P&L only on the
// shares the history accounts for; the rest is reported as unmatched
// instead of being guessed.
export const replayRealisedPnL = (orders) => {
  const positions = new Map();
  const symbols = new Map();

  for (const order of chronological(orders)) {
    const stats = symbols.get(order.name) ?? { realised: 0, buys: 0, sells: 0, unmatchedSellQty: 0 };
    const position = positions.get(order.name) ?? { qty: 0, avg: 0 };

    if (order.mode === "BUY") {
      const { totalQty, avg } = calculateWeightedAverage(position.qty, position.avg, order.qty, order.price);
      positions.set(order.name, { qty: totalQty, avg });
      stats.buys += 1;
    } else {
      const matched = Math.min(order.qty, position.qty);
      stats.realised += matched * (order.price - position.avg);
      stats.unmatchedSellQty += order.qty - matched;
      stats.sells += 1;

      const remaining = position.qty - matched;
      // A fully closed position starts fresh, exactly like the sell path
      // deleting the holding document.
      positions.set(order.name, remaining > 0 ? { qty: remaining, avg: position.avg } : { qty: 0, avg: 0 });
    }

    symbols.set(order.name, stats);
  }

  return symbols;
};

export const calculatePerformance = ({ orders, holdings, cash, openingBalance }) => {
  const realisedBySymbol = replayRealisedPnL(orders);
  const { totalInvested, totalCurrentValue, totalProfitLoss } = calculatePortfolioTotals(holdings);

  const unrealisedBySymbol = new Map(
    holdings.map((h) => [h.name, { qty: h.qty, ...calculateHoldingMetrics(h.qty, h.avg, h.price) }])
  );

  const names = [...new Set([...realisedBySymbol.keys(), ...unrealisedBySymbol.keys()])].sort();
  const bySymbol = names.map((name) => {
    const realised = realisedBySymbol.get(name);
    const unrealised = unrealisedBySymbol.get(name);
    return {
      name,
      qtyHeld: unrealised?.qty ?? 0,
      realisedPnL: roundMoney(realised?.realised ?? 0),
      unrealisedPnL: unrealised?.profitLoss ?? 0,
      buys: realised?.buys ?? 0,
      sells: realised?.sells ?? 0,
    };
  });

  const realisedPnL = roundMoney(
    [...realisedBySymbol.values()].reduce((sum, s) => sum + s.realised, 0)
  );
  const unmatchedSellQty = [...realisedBySymbol.values()].reduce((sum, s) => sum + s.unmatchedSellQty, 0);

  const totalAccountValue = roundMoney(cash + totalCurrentValue);
  const totalReturn = roundMoney(totalAccountValue - openingBalance);

  return {
    openingBalance,
    cash,
    investedValue: totalInvested,
    holdingsValue: totalCurrentValue,
    totalAccountValue,
    // Account-level truth: what the account is worth vs what it started with.
    totalReturn,
    totalReturnPercent: percentOf(totalReturn, openingBalance),
    // The two components. realised + unrealised equals totalReturn up to
    // paise-level rounding of average costs.
    realisedPnL,
    unrealisedPnL: totalProfitLoss,
    tradeCount: orders.length,
    unmatchedSellQty,
    bySymbol,
  };
};
