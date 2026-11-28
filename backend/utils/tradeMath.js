import { roundMoney } from "./money.js";

export const calculateTotalCost = (qty, price) => roundMoney(qty * price);

export const calculateWeightedAverage = (
  existingQty,
  existingAvg,
  incomingQty,
  incomingPrice
) => {
  const totalQty = existingQty + incomingQty;
  const avg = roundMoney((existingAvg * existingQty + incomingPrice * incomingQty) / totalQty);
  return { totalQty, avg };
};
