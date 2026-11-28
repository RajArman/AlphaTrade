import { Schema } from "mongoose";

const HoldingsSchema = new Schema({
  name: {
    type: String,
    required: true
  },
  qty: {
    type: Number,
    required: true
  },
  avg: {
    type: Number,
    required: true
  },
  // Last execution price for this holding. API responses replace it with
  // the live market price before sending (see withLivePrices in app.js).
  price: {
    type: Number,
    required: true
  },
  net: {
    type: Number
  },
  day: {
    type: Number
  },
  user: {
    type: Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
}, { timestamps: true });

// At most ONE holding per (user, stock), enforced by the database itself.
//
// Today's buy path is already serialized per user: every buy first writes
// the user's balance inside the transaction, so two concurrent buys by the
// same user collide on that document and MongoDB retries the loser (a
// mutation test confirmed duplicates don't appear even without this index).
// The index is defense in depth: any future write path that skips the
// balance update (imports, admin tools, a new order type) still can't
// create a duplicate holding. It also makes the { user, name } lookup an
// index seek.
HoldingsSchema.index({ user: 1, name: 1 }, { unique: true });

export { HoldingsSchema };
