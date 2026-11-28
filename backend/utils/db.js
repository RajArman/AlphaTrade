import mongoose from "mongoose";

// One shared MongoDB connection per process.
//
// On Vercel every function instance imports the app once ("cold start") and
// then serves many requests. Before this module, the app called
// mongoose.connect() without waiting for it and only logged a failure: if
// that single attempt failed, the instance stayed disconnected forever and
// every query sat in Mongoose's buffer for 10 s before failing with a 500.
//
// Now the connection is a cached promise: requests wait for it, a failed
// attempt is forgotten so the next request retries, and the real error is
// logged (and answered with a 503) on every failing request.

// Never let a connection string (which carries credentials) reach a log.
export const describeDbError = (error) =>
  `${error?.name ?? "Error"}: ${error?.message ?? error}`.replace(/mongodb(\+srv)?:\/\/\S+/gi, "<redacted>");

export const createDatabaseConnector = ({
  getUri = () => process.env.MONGO_URL,
  connect = (uri, options) => mongoose.connect(uri, options),
  connection = mongoose.connection,
} = {}) => {
  let pending = null;

  return () => {
    if (connection.readyState === 1) return Promise.resolve(connection);

    pending ??= Promise.resolve()
      // Fail in seconds, not the driver's default 30 s, so a request gets
      // an answer while the client is still waiting.
      .then(() => connect(getUri(), { serverSelectionTimeoutMS: 8000 }))
      .then(
        () => connection,
        (error) => {
          pending = null; // the next request tries again
          throw error;
        }
      );

    return pending;
  };
};

export const connectToDatabase = createDatabaseConnector();

// Express middleware: don't run any route until the database is connected.
export const requireDatabase =
  (connectFn = connectToDatabase) =>
  async (req, res, next) => {
    // CORS preflights need no database; answering them 503 would surface in
    // the browser as a misleading CORS error.
    if (req.method === "OPTIONS") return next();

    try {
      await connectFn();
      next();
    } catch (error) {
      console.error("Database connection error:", describeDbError(error));
      res.status(503).json({
        success: false,
        message: "Database unavailable. Please try again shortly.",
        // The error class only (e.g. MongoParseError, MongoServerSelectionError),
        // never the message: enough to diagnose, nothing sensitive.
        reason: error?.name ?? "Error",
      });
    }
  };
