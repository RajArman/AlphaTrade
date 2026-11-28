import rateLimit from "express-rate-limit";
import { MongoRateLimitStore } from "./mongoRateLimitStore.js";

// Per-USER rate limiting for authenticated routes. It must run after
// verifyUser: the counter is keyed by the user's id, not the IP, so users
// behind one NAT/office IP don't throttle each other, and one user can't
// dodge the limit by switching networks.
//
// Same MongoDB-backed store as the auth limiter, so the limit holds across
// Vercel serverless instances.
export const createUserRateLimiter = ({
  prefix,
  limit,
  windowMs = 60 * 1000,
  store = new MongoRateLimitStore({ prefix }),
  skip = () => process.env.NODE_ENV === "test",
}) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    store,
    keyGenerator: (req) => req.user._id.toString(),
    skip,
    message: {
      success: false,
      message: "Too many requests. Please slow down.",
    },
  });
