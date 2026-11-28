import express from "express";
import app from "../index.js";
import { requireDatabase } from "../utils/db.js";

// Vercel serverless entry. Every request first waits for the shared MongoDB
// connection (instant once connected); if it can't connect, the request
// gets a fast 503 with the real error logged, instead of hanging in
// Mongoose's 10 s buffer. `app` keeps its own settings (trust proxy, CORS).
const handler = express();
handler.use(requireDatabase());
handler.use(app);

export default handler;
