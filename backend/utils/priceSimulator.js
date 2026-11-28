// Builds the payloads the real-time layer pushes to clients. Prices come
// from the deterministic engine in marketPrice.js, so the Socket.IO stream,
// the GET /prices polling fallback and trade execution always agree.
import { priceFeed, getTick, TICK_MS } from "./marketPrice.js";

export { SIMULATED_SYMBOLS } from "./marketPrice.js";

// One snapshot = every symbol's price for the current 3-second tick.
// `tick` lets clients ignore an out-of-order (older) snapshot.
export const buildPriceSnapshot = (at = Date.now()) => ({
  tick: getTick(at),
  tickMs: TICK_MS,
  asOf: new Date(at).toISOString(),
  prices: priceFeed.getAllPrices(at),
});
