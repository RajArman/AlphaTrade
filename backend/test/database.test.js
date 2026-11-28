import { describe, test, expect, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { createDatabaseConnector, requireDatabase, describeDbError, connectToDatabase } from "../utils/db.js";

// A fake connection whose state the fake connect() controls.
const fakeDb = () => {
  const connection = { readyState: 0 };
  return { connection };
};

describe("createDatabaseConnector (cached connection promise)", () => {
  test("connects once and shares the promise between concurrent callers", async () => {
    const { connection } = fakeDb();
    const connect = vi.fn(async () => {
      connection.readyState = 1;
    });
    const connectDb = createDatabaseConnector({ getUri: () => "mongodb://db/app", connect, connection });

    await Promise.all([connectDb(), connectDb(), connectDb()]);
    await connectDb(); // already connected: no new attempt

    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith("mongodb://db/app", { serverSelectionTimeoutMS: 8000 });
  });

  test("a failed attempt is not cached: the next call retries (no permanently broken instance)", async () => {
    const { connection } = fakeDb();
    const connect = vi
      .fn()
      .mockRejectedValueOnce(new Error("cold start blip"))
      .mockImplementationOnce(async () => {
        connection.readyState = 1;
      });
    const connectDb = createDatabaseConnector({ connect, connection });

    await expect(connectDb()).rejects.toThrow("cold start blip");
    await expect(connectDb()).resolves.toBe(connection);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  test("a connect() that throws synchronously still becomes a rejected promise", async () => {
    const connectDb = createDatabaseConnector({
      connect: () => {
        throw new Error("sync failure");
      },
      connection: { readyState: 0 },
    });

    await expect(connectDb()).rejects.toThrow("sync failure");
  });

  test("the default connector resolves immediately when Mongoose is already connected", async () => {
    expect(mongoose.connection.readyState).toBe(1); // test/setup.js connected it
    await expect(connectToDatabase()).resolves.toBe(mongoose.connection);
  });
});

describe("requireDatabase middleware", () => {
  const appWith = (connectFn) => {
    const app = express();
    app.use(requireDatabase(connectFn));
    app.all("/x", (req, res) => res.json({ ok: true }));
    return app;
  };

  test("lets the request through once the database is connected", async () => {
    const res = await request(appWith(async () => {})).get("/x");
    expect(res.status).toBe(200);
  });

  test("answers 503 fast with the error class, logging the real error without the connection string", async () => {
    const error = Object.assign(new Error('Invalid scheme in "mongodb+srv://user:secret@host/db"'), {
      name: "MongoParseError",
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await request(appWith(() => Promise.reject(error))).get("/x");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      success: false,
      message: "Database unavailable. Please try again shortly.",
      reason: "MongoParseError",
    });
    const logged = log.mock.calls.flat().join(" ");
    expect(logged).toContain("MongoParseError");
    expect(logged).not.toContain("secret");
  });

  test("CORS preflights skip the database check", async () => {
    const connectFn = vi.fn(() => Promise.reject(new Error("down")));

    const res = await request(appWith(connectFn)).options("/x");

    expect(res.status).not.toBe(503);
    expect(connectFn).not.toHaveBeenCalled();
  });

  test("the real app behind the middleware works end to end", async () => {
    const { default: app } = await import("../app.js");
    const handler = express();
    handler.use(requireDatabase());
    handler.use(app);

    const res = await request(handler).get("/prices/INFY");
    expect(res.status).toBe(200);
  });
});

describe("describeDbError", () => {
  test("redacts mongodb:// and mongodb+srv:// connection strings", () => {
    const message = describeDbError(new Error("bad mongodb://u:p@h:27017/x and MONGODB+SRV://u:p@c.net/db?x=1"));
    expect(message).toBe("Error: bad <redacted> and <redacted>");
  });

  test("handles a non-Error value", () => {
    expect(describeDbError("plain")).toBe("Error: plain");
  });
});
