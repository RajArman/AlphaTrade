import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";

import {
  buyOrderSchema,
  sellOrderSchema,
  idempotencyKeySchema,
  exchangeCodeSchema,
  loginSchema,
  MAX_ORDER_QTY,
} from "../utils/validation.js";
import { createToken, SESSION_TTL_SECONDS } from "../utils/createToken.js";
import { hashLoginCode, LOGIN_CODE_TTL_MS } from "../model/LoginCodeModel.js";

test("orders for symbols outside the listed market are rejected", () => {
  for (const schema of [buyOrderSchema, sellOrderSchema]) {
    const result = schema.safeParse({ name: "GOOGL", qty: 1 });
    assert.equal(result.success, false);
    assert.equal(result.error.issues[0].message, "Unknown stock symbol");
  }
});

test("quantity must be a whole number of shares", () => {
  const result = buyOrderSchema.safeParse({ name: "INFY", qty: 1.5 });
  assert.equal(result.success, false);
  assert.equal(result.error.issues[0].message, "Quantity must be a whole number");
});

test("quantity is capped per order", () => {
  assert.equal(buyOrderSchema.safeParse({ name: "INFY", qty: MAX_ORDER_QTY }).success, true);
  assert.equal(buyOrderSchema.safeParse({ name: "INFY", qty: MAX_ORDER_QTY + 1 }).success, false);
});

test("the expected price is optional - the server prices the order itself", () => {
  const result = sellOrderSchema.safeParse({ name: "TCS", qty: 2 });
  assert.equal(result.success, true);
  assert.equal(result.data.price, undefined);
});

test("Idempotency-Key accepts UUIDs and rejects short or unsafe values", () => {
  assert.equal(idempotencyKeySchema.safeParse("3f2b8c1e-9a7d-4c2f-b1e0-5d6a7b8c9d0e").success, true);
  assert.equal(idempotencyKeySchema.safeParse("short").success, false);
  assert.equal(idempotencyKeySchema.safeParse("has spaces in it").success, false);
  assert.equal(idempotencyKeySchema.safeParse("x".repeat(101)).success, false);
});

test("login input errors are readable via .issues (Zod 4 has no .errors)", () => {
  const result = loginSchema.safeParse({ email: "not-an-email", password: "x" });
  assert.equal(result.success, false);
  assert.equal(result.error.errors, undefined); // the bug that caused login 500s
  assert.equal(result.error.issues[0].message, "Invalid email address");
});

test("login codes must look like real codes before the database is queried", () => {
  assert.equal(exchangeCodeSchema.safeParse({ code: "abc" }).success, false);
  assert.equal(exchangeCodeSchema.safeParse({ code: "a".repeat(43) }).success, true);
});

test("JWT lifetime matches the cookie lifetime (1 day)", () => {
  process.env.TOKEN_KEY = process.env.TOKEN_KEY || "unit-test-key";
  const { iat, exp } = jwt.decode(createToken("user-1"));

  assert.equal(SESSION_TTL_SECONDS, 24 * 60 * 60);
  assert.equal(exp - iat, SESSION_TTL_SECONDS);
});

test("login codes are stored hashed and expire within a minute", () => {
  const code = "example-code-value-123456";

  assert.equal(hashLoginCode(code), hashLoginCode(code)); // deterministic lookup
  assert.notEqual(hashLoginCode(code), code); // never stored raw
  assert.equal(hashLoginCode(code).length, 64); // sha-256 hex
  assert.equal(LOGIN_CODE_TTL_MS, 60 * 1000);
});
