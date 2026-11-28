// All monetary values (prices, order values, balances, average cost) are
// rounded to 2 decimal places (paise) at the point they're computed or
// written. Binary floating point can't represent most decimals exactly
// (0.1 + 0.2 !== 0.3), so without this, balances slowly drift to values
// like 98444.54999999999 after many trades.
//
// Number.EPSILON nudges values like 1.005 (stored as 1.00499999...) so they
// round the way a human expects.
export const roundMoney = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
