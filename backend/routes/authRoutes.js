import {Router} from "express";
import rateLimit from "express-rate-limit";
import { signup, login, logout, exchangeLoginCode } from "../controllers/authController.js";
import { verifyUser } from "../middlewares/authMiddleware.js";
import { MongoRateLimitStore } from "../utils/mongoRateLimitStore.js";

const router = Router();

// Brute-force protection: 10 attempts per 15 minutes per IP, shared across
// /signup, /login and /exchange (all credential/account endpoints).
//
// The counter lives in MongoDB (MongoRateLimitStore), not process memory,
// so the limit holds on Vercel serverless where consecutive requests may
// be served by different instances. Accurate per-client keys also need
// `app.set("trust proxy", 1)` (see app.js) - otherwise every user behind
// Vercel's proxy would share the proxy's IP and one counter.
export const createAuthRateLimiter = ({
  limit = 10,
  windowMs = 15 * 60 * 1000,
  store = new MongoRateLimitStore({ prefix: "auth:" }),
  skip = () => process.env.NODE_ENV === "test",
} = {}) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    store,
    // The automated suite legitimately calls signup/login far more than
    // 10 times; the limiter itself is tested separately with skip disabled.
    skip,
    message: {
      success: false,
      message: "Too many attempts. Please try again later.",
    },
  });

const authRateLimiter = createAuthRateLimiter();

// SIGNUP route
router.post("/signup", authRateLimiter, signup);
// LOGIN route
router.post("/login", authRateLimiter, login);
// One-time login code -> session (cross-domain handoff to the dashboard)
router.post("/exchange", authRateLimiter, exchangeLoginCode);
// verifyUser route
router.get("/me", verifyUser, (req, res) => {
    res.status(200).json({
        success: true,
        user: req.user,
    });
});
// Logout route
router.post("/logout", logout);

export default router;
