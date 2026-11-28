import { z } from "zod";
import { SYMBOLS } from "./marketPrice.js";

export const signupSchema = z.object({
  email: z.string().email("Invalid email address"),
  username: z.string().min(3, "Username must be at least 3 characters"),
  password: z.string().min(6, "Password must be at least 6 characters"),
});

export const loginSchema = z.object({
  email: z.string().email("Invalid email address"),
  password: z.string().min(6, "Password is too short"),
});

export const exchangeCodeSchema = z.object({
  code: z.string().min(20, "Invalid login code").max(200, "Invalid login code"),
});

export const MAX_ORDER_QTY = 10000;

// Shared by buy and sell. Note what is NOT accepted from the client: the
// execution price. `price` is only the price the user saw (the dashboard's
// price box), used for the slippage check - the server always fills at its
// own market price (see priceFeed in utils/marketPrice.js).
const orderSchema = z.object({
  name: z
    .string()
    .min(1, "Stock name is required")
    .refine((symbol) => SYMBOLS.includes(symbol), "Unknown stock symbol"),
  qty: z.coerce
    .number()
    .int("Quantity must be a whole number")
    .positive("Quantity must be a positive number")
    .max(MAX_ORDER_QTY, `Quantity cannot exceed ${MAX_ORDER_QTY}`),
  price: z.coerce.number().positive("Price must be a positive number").optional(),
});

export const buyOrderSchema = orderSchema;
export const sellOrderSchema = orderSchema;

// Optional Idempotency-Key header: lets a client safely retry an order
// (network blip, double click) without it executing twice.
export const idempotencyKeySchema = z
  .string()
  .min(8, "Idempotency-Key must be 8-100 characters")
  .max(100, "Idempotency-Key must be 8-100 characters")
  .regex(/^[A-Za-z0-9_-]+$/, "Idempotency-Key may only contain letters, digits, - and _");

// --- Route parameters ----------------------------------------------------

// GET /prices/:symbol. Shape is checked here (400 for junk); whether the
// symbol is LISTED is a separate 404 in the route. Symbols are upper-case
// and may contain "&" (M&M), sent URL-encoded as M%26M.
export const symbolParamSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9&.-]{1,20}$/, "Invalid stock symbol");

// GET /orders/:id - a MongoDB ObjectId (24 hex characters). Validating it
// first turns a malformed id into a 400 instead of a Mongoose CastError.
export const objectIdParamSchema = z
  .string()
  .regex(/^[a-f0-9]{24}$/i, "Invalid order id");
