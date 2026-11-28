import { roundMoney } from "./money.js";

export const calculateHoldingMetrics = (qty, avg, currentPrice) => {
  const investedValue = roundMoney(qty * avg);
  const currentValue = roundMoney(qty * currentPrice);
  const profitLoss = roundMoney(currentValue - investedValue);
  const profitLossPercent =
    investedValue > 0 ? roundMoney((profitLoss / investedValue) * 100) : 0;

  return { investedValue, currentValue, profitLoss, profitLossPercent };
};

// `holding.price` is the price to value the holding at. The routes pass
// holdings whose `price` has already been replaced with the LIVE market
// price (see withLivePrices in app.js), so current value / P&L move with
// the market instead of freezing at the last trade price.
export const calculatePortfolioTotals = (holdings) => {
  const { totalInvested, totalCurrentValue } = holdings.reduce(
    (totals, holding) => {
      const { investedValue, currentValue } = calculateHoldingMetrics(
        holding.qty,
        holding.avg,
        holding.price
      );

      totals.totalInvested += investedValue;
      totals.totalCurrentValue += currentValue;
      return totals;
    },
    { totalInvested: 0, totalCurrentValue: 0 }
  );

  const roundedInvested = roundMoney(totalInvested);
  const roundedCurrent = roundMoney(totalCurrentValue);
  const totalProfitLoss = roundMoney(roundedCurrent - roundedInvested);
  const totalProfitLossPercent =
    roundedInvested > 0 ? roundMoney((totalProfitLoss / roundedInvested) * 100) : 0;

  return {
    totalInvested: roundedInvested,
    totalCurrentValue: roundedCurrent,
    totalProfitLoss,
    totalProfitLossPercent,
  };
};

export const calculateTotalAccountValue = (walletBalance, totalCurrentValue) =>
  roundMoney(walletBalance + totalCurrentValue);
