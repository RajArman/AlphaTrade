import { describe, test, expect } from "vitest";
import request from "supertest";
import express from "express";
import jwt from "jsonwebtoken";
import app from "../app.js";
import User from "../model/UserModel.js";
import LoginCode, { issueLoginCode, redeemLoginCode, LOGIN_CODE_TTL_MS } from "../model/LoginCodeModel.js";
import { createAuthRateLimiter } from "../routes/authRoutes.js";
import { MongoRateLimitStore, RateLimitHit } from "../utils/mongoRateLimitStore.js";
import { SESSION_TTL_SECONDS } from "../utils/createToken.js";
import { uniqueUser, signupUser, authed } from "./helpers.js";

const login = (body) => request(app).post("/auth/login").send(body);
const exchange = (code) => request(app).post("/auth/exchange").send({ code });

describe("Login input validation (regression: invalid input used to return 500)", () => {
  test("an invalid email returns 400 with a readable message, not 500", async () => {
    const res = await login({ email: "not-an-email", password: "secret123" });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Invalid email address");
  });

  test("a too-short password returns 400", async () => {
    const res = await login({ email: "someone@example.com", password: "123" });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Password is too short");
  });

  test("a missing body returns 400", async () => {
    const res = await request(app).post("/auth/login");
    expect(res.status).toBe(400);
  });
});

describe("One-time login code exchange (no JWT in URLs)", () => {
  test("a fresh code is exchanged for a working session token", async () => {
    const { payload } = await signupUser();
    const loginRes = await login({ email: payload.email, password: payload.password });

    const res = await exchange(loginRes.body.loginCode);

    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user.email).toBe(payload.email);

    const me = await request(app).get("/auth/me").set("Authorization", authed(res.body.token));
    expect(me.status).toBe(200);
  });

  test("a code works exactly once", async () => {
    const { loginCode } = await signupUser(); // helper already redeemed it

    const reuse = await exchange(loginCode);

    expect(reuse.status).toBe(401);
    expect(reuse.body.message).toBe("Login code is invalid or expired");
  });

  test("two simultaneous redemptions of one code: only one gets a session", async () => {
    const payload = uniqueUser();
    const signup = await request(app).post("/auth/signup").send(payload);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => exchange(signup.body.loginCode))
    );

    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 401)).toHaveLength(4);
  });

  test("an expired code is refused", async () => {
    const user = await User.create({ email: "e@x.com", username: "expired", password: "hash" });
    const issuedLongAgo = Date.now() - LOGIN_CODE_TTL_MS - 1000;
    const code = await issueLoginCode(user._id, issuedLongAgo);

    expect(await redeemLoginCode(code)).toBeNull();
    expect((await exchange(code)).status).toBe(401);
  });

  test("codes are stored only as hashes", async () => {
    const payload = uniqueUser();
    const signup = await request(app).post("/auth/signup").send(payload);

    const stored = await LoginCode.findOne({});
    expect(stored.codeHash).not.toBe(signup.body.loginCode);
    expect(await LoginCode.findOne({ codeHash: signup.body.loginCode })).toBeNull();
  });

  test("a code for a user deleted before redemption is refused", async () => {
    const payload = uniqueUser();
    const signup = await request(app).post("/auth/signup").send(payload);
    await User.deleteMany({});

    expect((await exchange(signup.body.loginCode)).status).toBe(401);
  });

  test("a malformed code is rejected before touching the database", async () => {
    expect((await exchange("abc")).status).toBe(400);
  });

  test("the session cookie and the JWT expire together (1 day)", async () => {
    const { payload } = await signupUser();
    const loginRes = await login({ email: payload.email, password: payload.password });
    const res = await exchange(loginRes.body.loginCode);

    const cookie = res.headers["set-cookie"].find((c) => c.startsWith("token="));
    expect(cookie).toMatch(new RegExp(`Max-Age=${SESSION_TTL_SECONDS}`));
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);

    const { iat, exp } = jwt.decode(res.body.token);
    expect(exp - iat).toBe(SESSION_TTL_SECONDS);
  });

  test("logout clears the session cookie", async () => {
    const res = await request(app).post("/auth/logout");

    expect(res.status).toBe(200);
    const cookie = res.headers["set-cookie"].find((c) => c.startsWith("token="));
    expect(cookie).toMatch(/Expires=Thu, 01 Jan 1970/);
  });
});

describe("Auth rate limiting (MongoDB-backed, works across serverless instances)", () => {
  const buildLimitedApp = (limit, windowMs = 60_000) => {
    const limited = express();
    limited.set("trust proxy", 1);
    limited.post(
      "/login",
      createAuthRateLimiter({ limit, windowMs, skip: () => false, store: new MongoRateLimitStore({ prefix: "t:" }) }),
      (req, res) => res.json({ ok: true })
    );
    return limited;
  };

  test("the (limit+1)th attempt from one client gets 429", async () => {
    const limited = buildLimitedApp(3);
    const ip = { "X-Forwarded-For": "203.0.113.7" };

    const statuses = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await request(limited).post("/login").set(ip)).status);
    }

    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  test("two separate app instances share one counter (the serverless problem)", async () => {
    // Two express apps = two "serverless instances". With the old in-memory
    // store each would allow 3; with the shared store the total is 3.
    const instanceA = buildLimitedApp(3);
    const instanceB = buildLimitedApp(3);
    const ip = { "X-Forwarded-For": "198.51.100.23" };

    const statuses = [];
    for (const instance of [instanceA, instanceB, instanceA, instanceB]) {
      statuses.push((await request(instance).post("/login").set(ip)).status);
    }

    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  test("different client IPs get separate limits (trust proxy reads X-Forwarded-For)", async () => {
    const limited = buildLimitedApp(1);

    const a = await request(limited).post("/login").set("X-Forwarded-For", "192.0.2.1");
    const b = await request(limited).post("/login").set("X-Forwarded-For", "192.0.2.2");

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
  });

  test("simultaneous attempts are counted atomically (no lost increments)", async () => {
    const limited = buildLimitedApp(5);
    const ip = { "X-Forwarded-For": "203.0.113.99" };

    const results = await Promise.all(
      Array.from({ length: 12 }, () => request(limited).post("/login").set(ip))
    );

    expect(results.filter((r) => r.status === 200)).toHaveLength(5);
    expect(results.filter((r) => r.status === 429)).toHaveLength(7);
  });

  test("an expired window starts counting again from 1", async () => {
    const store = new MongoRateLimitStore({ prefix: "w:" });
    store.init({ windowMs: 60_000 });

    await store.increment("client");
    await RateLimitHit.updateOne({ _id: "w:client" }, { $set: { resetAt: new Date(Date.now() - 1) } });
    const afterExpiry = await store.increment("client");

    expect(afterExpiry.totalHits).toBe(1);
    expect(afterExpiry.resetTime.getTime()).toBeGreaterThan(Date.now());
  });

  test("decrement and resetKey adjust the stored count", async () => {
    const store = new MongoRateLimitStore({ prefix: "d:" });
    store.init({ windowMs: 60_000 });

    await store.increment("client");
    await store.increment("client");
    await store.decrement("client");
    expect((await RateLimitHit.findById("d:client")).hits).toBe(1);

    await store.resetKey("client");
    expect(await RateLimitHit.findById("d:client")).toBeNull();
  });
});
