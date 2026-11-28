import { roundMoney } from "./money.js";

// Simulated demo market data only - NOT real prices. AlphaTrade has no
// external stock feed. These symbols/base prices mirror the dashboard's
// static watchlist (dashboard/src/data/data.js).
export const SIMULATED_SYMBOLS = [
  { symbol: "INFY", basePrice: 1555.45 },
  { symbol: "ONGC", basePrice: 116.8 },
  { symbol: "TCS", basePrice: 3194.8 },
  { symbol: "KPITTECH", basePrice: 266.45 },
  { symbol: "QUICKHEAL", basePrice: 308.55 },
  { symbol: "WIPRO", basePrice: 577.75 },
  { symbol: "M&M", basePrice: 779.8 },
  { symbol: "RELIANCE", basePrice: 2112.4 },
  { symbol: "HUL", basePrice: 512.4 },
];

export const SYMBOLS = SIMULATED_SYMBOLS.map(({ symbol }) => symbol);

// One price "tick" per 3 seconds - the same cadence the Socket.IO stream
// and the dashboard's polling fallback use.
export const TICK_MS = 3000;

const MIN_PRICE = 0.05;
const BASE_PRICES = new Map(SIMULATED_SYMBOLS.map(({ symbol, basePrice }) => [symbol, basePrice]));

// Why a deterministic price function instead of a random walk held in memory?
//
// The API runs on Vercel serverless: many short-lived instances, no shared
// memory. A random walk lives in one process's memory, so two instances
// would disagree about "the current price" - and the server couldn't
// execute trades at a price it can't compute. Here the price is a pure
// function of (symbol, time bucket): every instance, the Socket.IO stream
// and the polling endpoint compute the SAME price for the same 3-second
// window, with no database or shared state.
//
// Shape: three slow sine "waves" (phases seeded per symbol, so symbols move
// independently) plus a small per-tick hashed jitter. Prices stay within
// about +/-7% of base and move at most ~0.6% per tick.
const WAVES = [
  { amplitude: 0.04, periodTicks: 2400 }, // ~2 hours
  { amplitude: 0.02, periodTicks: 400 }, // ~20 minutes
  { amplitude: 0.008, periodTicks: 60 }, // ~3 minutes
];
const JITTER = 0.002; // +/-0.2% per tick

// FNV-1a 32-bit hash -> deterministic pseudo-random number in [0, 1).
const unitHash = (input) => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 2 ** 32;
};

export class UnknownSymbolError extends Error {
  constructor(symbol) {
    super(`Unknown stock symbol: ${symbol}`);
    this.name = "UnknownSymbolError";
  }
}

export const isKnownSymbol = (symbol) => BASE_PRICES.has(symbol);

export const getTick = (at = Date.now()) => Math.floor(at / TICK_MS);

export const priceAtTick = (symbol, tick) => {
  const basePrice = BASE_PRICES.get(symbol);
  if (basePrice === undefined) {
    throw new UnknownSymbolError(symbol);
  }

  let drift = 0;
  WAVES.forEach(({ amplitude, periodTicks }, i) => {
    const phase = unitHash(`${symbol}:phase:${i}`) * 2 * Math.PI;
    drift += amplitude * Math.sin((2 * Math.PI * tick) / periodTicks + phase);
  });

  const jitter = (unitHash(`${symbol}:tick:${tick}`) - 0.5) * 2 * JITTER;

  return Math.max(roundMoney(basePrice * (1 + drift + jitter)), MIN_PRICE);
};

export const getAllPricesAt = (at = Date.now()) => {
  const tick = getTick(at);
  return SYMBOLS.map((symbol) => ({ symbol, price: priceAtTick(symbol, tick) }));
};

// The single place the trading routes ask "what does this stock cost
// right now?". It's an object (not a bare function export) so integration
// tests can stub `priceFeed.getPrice` to pin exact prices - production
// code never reassigns it.
export const priceFeed = {
  getPrice(symbol, at = Date.now()) {
    return priceAtTick(symbol, getTick(at));
  },
  getAllPrices(at = Date.now()) {
    return getAllPricesAt(at);
  },
};

// Market orders carry the price the user SAW as `expectedPrice` (the
// dashboard's price box). The server always executes at its own price, but
// refuses if the market moved more than this since the user looked -
// standard slippage protection, so nobody is surprised by the fill price.
export const MAX_SLIPPAGE_PERCENT = 2;

export const exceedsSlippage = (expectedPrice, executionPrice) =>
  Math.abs(executionPrice - expectedPrice) / expectedPrice > MAX_SLIPPAGE_PERCENT / 100;
