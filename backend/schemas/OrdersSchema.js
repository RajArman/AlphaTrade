import { Schema } from "mongoose";

const OrdersSchema = new Schema({
    name: {
        type: String,
        required: true
    },
    qty: {
        type: Number,
        required: true,
        min: [1, "Quantity must be at least 1"]
    },
    // The server's execution price (never a client-supplied value).
    price: {
        type: Number,
        required: true
    },
    mode: {
        type: String,
        enum: ['BUY', 'SELL'], // STRICTLY restricts to these two values
        uppercase: true, // Automatically converts "buy" -> "BUY"
        required: true
    },
    user: {
        type: Schema.Types.ObjectId,
        ref: "User",
        required: true,
    },
    // Optional client-generated key (Idempotency-Key header). A retried
    // request with the same key returns this order's result instead of
    // trading again.
    idempotencyKey: {
        type: String,
    },
    // Wallet balance right after this order - lets an idempotent replay
    // return exactly what the original request returned.
    balanceAfter: {
        type: Number,
    },
}, { timestamps: true });

// Serves GET /allOrders (this user's orders, newest first) from the index
// instead of a collection scan + in-memory sort.
OrdersSchema.index({ user: 1, createdAt: -1 });

// Unique per user, only for orders that actually carry a key. Two
// concurrent requests with the same key can't both commit: the second
// insert violates this index and its transaction aborts.
OrdersSchema.index(
    { user: 1, idempotencyKey: 1 },
    { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } }
);

export { OrdersSchema };
