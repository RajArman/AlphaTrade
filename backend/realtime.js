import { Server } from "socket.io";
import { TICK_MS } from "./utils/marketPrice.js";
import { buildPriceSnapshot } from "./utils/priceSimulator.js";

// Attaches the Socket.IO price stream to an HTTP server.
//
// Only used on a persistent Node process (local dev, or a non-serverless
// host): a WebSocket needs a long-lived process to keep connections open.
// On Vercel serverless the dashboard detects that the socket can't connect
// and falls back to polling GET /prices, which returns the SAME prices
// (both come from the deterministic engine in utils/marketPrice.js).
export const attachRealtime = (httpServer, { corsOrigins, intervalMs = TICK_MS, now = Date.now } = {}) => {
  const io = new Server(httpServer, {
    cors: {
      origin: corsOrigins,
      credentials: true,
    },
  });

  io.on("connection", (socket) => {
    // Send the current snapshot right away, so a newly opened dashboard
    // doesn't sit empty until the next tick.
    socket.emit("priceUpdate", buildPriceSnapshot(now()));
  });

  // One shared interval for all connected clients, broadcasting via
  // io.emit - not one interval per socket.
  const interval = setInterval(() => {
    io.emit("priceUpdate", buildPriceSnapshot(now()));
  }, intervalMs);

  const stop = () => {
    clearInterval(interval);
    io.close();
  };

  httpServer.on("close", () => clearInterval(interval));

  return { io, stop };
};
