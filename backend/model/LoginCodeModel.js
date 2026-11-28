import crypto from "crypto";
import mongoose from "mongoose";

// One-time login codes: how a login on the marketing site (one domain)
// hands the session to the dashboard (another domain) WITHOUT putting the
// JWT in a URL. The URL carries a random code that:
//   - is single-use (redeemed with an atomic findOneAndDelete),
//   - expires after 60 seconds,
//   - is stored only as a SHA-256 hash, so a database leak can't be replayed.
export const LOGIN_CODE_TTL_MS = 60 * 1000;

const LoginCodeSchema = new mongoose.Schema({
  codeHash: { type: String, required: true, unique: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  expiresAt: { type: Date, required: true },
});

// MongoDB's TTL monitor deletes expired codes automatically (it runs about
// once a minute, so redemption also checks expiresAt explicitly).
LoginCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const LoginCode = mongoose.model("LoginCode", LoginCodeSchema);

export const hashLoginCode = (code) => crypto.createHash("sha256").update(code).digest("hex");

export const issueLoginCode = async (userId, now = Date.now()) => {
  const code = crypto.randomBytes(32).toString("base64url");
  await LoginCode.create({
    codeHash: hashLoginCode(code),
    user: userId,
    expiresAt: new Date(now + LOGIN_CODE_TTL_MS),
  });
  return code;
};

// Returns the user id the code was issued for, or null if the code is
// unknown, expired or already used. Find-and-delete in ONE operation means
// two concurrent redemptions of the same code can't both succeed.
export const redeemLoginCode = async (code, now = Date.now()) => {
  const redeemed = await LoginCode.findOneAndDelete({
    codeHash: hashLoginCode(code),
    expiresAt: { $gt: new Date(now) },
  });
  return redeemed ? redeemed.user : null;
};

export default LoginCode;
