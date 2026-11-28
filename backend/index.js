import { createServer } from "http";

import app, { corsOrigins } from "./app.js";
import { attachRealtime } from "./realtime.js";
import { connectToDatabase, describeDbError } from "./utils/db.js";

const PORT = process.env.PORT || 3002;

// Start connecting at startup (warms the connection on a serverless cold
// start). Requests on Vercel also wait for this same cached promise - see
// requireDatabase in api/index.js - and a failed attempt is retried.
connectToDatabase()
  .then(() => {
    console.log("DB connected");
  })
  .catch((error) => {
    console.error("Database connection error:", describeDbError(error));
  });

// Start the persistent server (HTTP + Socket.IO price stream) everywhere
// except the Vercel serverless deployment, which imports `app` through
// api/index.js and has no long-lived process to hold sockets open. There,
// the dashboard falls back to polling GET /prices.
if (process.env.NODE_ENV !== "production") {
  const httpServer = createServer(app);

  attachRealtime(httpServer, { corsOrigins });

  httpServer.listen(PORT, () => {
    console.log("APP started on port", PORT);
  });
}

export default app;
