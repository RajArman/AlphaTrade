import mongoose from "mongoose";

// A shared store for express-rate-limit, backed by MongoDB.
//
// Why: the default in-memory store counts requests per PROCESS. On Vercel
// serverless every request may hit a different short-lived instance, so an
// in-memory limit of "10 attempts" was effectively unlimited. MongoDB is
// already shared by every instance, so counting there makes the limit real
// without adding new infrastructure.
const RateLimitHitSchema = new mongoose.Schema(
  {
    _id: { type: String }, // the client key, e.g. "auth:<ip>"
    hits: { type: Number, required: true },
    resetAt: { type: Date, required: true },
  },
  { versionKey: false }
);

// Expired windows are cleaned up automatically by MongoDB's TTL monitor.
RateLimitHitSchema.index({ resetAt: 1 }, { expireAfterSeconds: 0 });

export const RateLimitHit = mongoose.model("RateLimitHit", RateLimitHitSchema);

export class MongoRateLimitStore {
  constructor({ prefix = "rl:" } = {}) {
    this.prefix = prefix;
    this.windowMs = 60 * 1000;
  }

  // Called by express-rate-limit with the limiter's options.
  init(options) {
    this.windowMs = options.windowMs;
  }

  key(key) {
    return `${this.prefix}${key}`;
  }

  // ONE atomic upsert per request: if the current window is still open,
  // add a hit; otherwise start a new window at 1. Two concurrent requests
  // can't both read "9 hits" and both write "10" - the database applies
  // the increments one after the other.
  async increment(key) {
    const now = new Date();
    const windowOpen = { $gt: ["$resetAt", now] };

    const doc = await RateLimitHit.findOneAndUpdate(
      { _id: this.key(key) },
      [
        {
          $set: {
            hits: { $cond: [windowOpen, { $add: ["$hits", 1] }, 1] },
            resetAt: {
              $cond: [windowOpen, "$resetAt", new Date(now.getTime() + this.windowMs)],
            },
          },
        },
      ],
      // Mongoose 9 only accepts an update *pipeline* (the [...] form, which
      // is what lets one operation read and write the same fields) when
      // explicitly opted in.
      { upsert: true, returnDocument: "after", updatePipeline: true }
    );

    return { totalHits: doc.hits, resetTime: doc.resetAt };
  }

  async decrement(key) {
    await RateLimitHit.updateOne(
      { _id: this.key(key), hits: { $gt: 0 } },
      { $inc: { hits: -1 } }
    );
  }

  async resetKey(key) {
    await RateLimitHit.deleteOne({ _id: this.key(key) });
  }
}
