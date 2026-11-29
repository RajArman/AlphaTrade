# AlphaTrade

A full-stack paper-trading platform where users trade stocks with a virtual wallet — real trade execution and portfolio math, simulated market data.

> Built on a base UI/marketing site by Vinayak Gawade (initial commits, Oct 2025 – Jan 2026). The paper-trading engine, real-time prices, caching, tests and CI were added by Arman Raj — see `git log` for the exact split.

**Live demo:** [alpha-trade-6k67.vercel.app](https://alpha-trade-6k67.vercel.app) (sign up / log in) · Dashboard: [alpha-trade-hbht.vercel.app](https://alpha-trade-hbht.vercel.app) · API: [alpha-trade-iota.vercel.app](https://alpha-trade-iota.vercel.app/prices)

---

## 📌 About the Project

AlphaTrade lets a user sign up, receive a virtual starting balance (₹1,00,000), and buy/sell stocks against simulated, real-time-updating prices. The **server decides every execution price**; each trade is validated and applied atomically against the user's wallet and holdings, so the portfolio, transaction history, and balance shown on the dashboard always reflect a consistent state — there's no client-side trust involved in the financial calculations.

The project is split into three independent apps: a marketing/auth site (`frontend/`), the trading dashboard (`dashboard/`), and a shared Express/MongoDB API (`backend/`).

## ✨ Features

- **Authentication** — signup/login/logout with bcrypt hashing and Zod validation; the session is handed from the marketing site to the dashboard with a **single-use, 60-second login code** (never the JWT in a URL); auth endpoints are rate-limited with a **MongoDB-backed store** that holds across serverless instances; every trading request is scoped to the authenticated user
- **Virtual wallet** — every new account starts with ₹1,00,000; balances are rounded to paise inside the database on every update
- **Server-authoritative market orders** — the server fills at its own price; the price the user saw is checked against a **2% slippage tolerance** (409 if the market moved further); only listed symbols, whole-share quantities
- **Atomic, concurrency-safe execution** — MongoDB transactions + conditional atomic updates: no overdraft, no overselling, verified by tests that fire 20 simultaneous orders
- **Idempotent orders** — an `Idempotency-Key` per order attempt means a double click or a retried request executes once
- **Holdings & weighted average cost**, **portfolio P&L at live prices**, **transaction history** (newest first, index-backed)
- **Real-time prices** — a deterministic simulated price engine streamed over **Socket.IO** every 3 s; where WebSockets aren't available (Vercel serverless) the dashboard **falls back to polling** `GET /prices` — same prices, same cadence
- **Redis cache** for per-user holdings and order history, invalidated after each committed trade, with automatic MongoDB fallback when Redis is unavailable

## 🛠️ Tech Stack

### Frontend
- **Dashboard** — React 19, Vite, React Router, Axios, Material UI, Chart.js (`react-chartjs-2`), Socket.IO client
- **Marketing site** — React 19, Vite, React Router, Bootstrap 5

### Backend
- Node.js, Express 5
- Socket.IO (real-time price simulation)
- Zod (request validation)
- express-rate-limit with a custom MongoDB store (per-IP on auth, per-user on trading and analytics)

### Database
- MongoDB with Mongoose
- Redis — optional caching layer (`redis` / node-redis client) for per-user holdings and order history

### Authentication
- JWT (`jsonwebtoken`), bcrypt password hashing (`bcryptjs`)
- One-time login codes (SHA-256-hashed, TTL-indexed) for the cross-domain handoff
- Auth rate limiting shared across instances via MongoDB

### Testing
- **Backend unit tests** — Node.js's built-in test runner (`node:test`), no external testing framework
- **Backend integration tests** — Vitest + Supertest + `mongodb-memory-server` (real in-memory MongoDB)
- **Marketing site** — Vitest + React Testing Library

### CI
- GitHub Actions

## 📂 Project Structure

```
AlphaTrade
├── backend
│   ├── controllers/     # Auth request handlers
│   ├── model/            # Mongoose models (User, Holding, Order)
│   ├── schemas/          # Mongoose schemas
│   ├── routes/            # Express route definitions
│   ├── middlewares/    # JWT auth middleware
│   ├── utils/               # Validation, trade math, caching, price simulation
│   ├── tests/                # node:test unit tests
│   └── test/                  # Vitest + Supertest integration tests
│
├── dashboard                 # Trading dashboard (post-login app)
│   └── src/components/    # Holdings, Orders, Summary, Buy/Sell windows, etc.
│
└── frontend                     # Marketing site, login/signup
    └── src/
        ├── landing_page/     # Home, about, pricing, products, support
        └── test/                    # Vitest component tests
```

## 🧪 Testing

**251 backend tests** (112 unit + 139 integration) **+ 2 frontend tests**, all passing in CI ([run 46176621162](https://github.com/RajArman/AlphaTrade/actions/runs/46176621162)).

| Suite | Runner | Tests | Coverage |
|---|---|---|---|
| Backend unit | Node's built-in `node:test` | 112 | 100% lines on the trade-logic modules (`tradeMath`, `portfolioMath`, `portfolioAnalytics`, `marketPrice`, `money`, `validation`) |
| Backend integration | Vitest + Supertest + `mongodb-memory-server` replica set | 139 | API layer: 99.81% lines, 99.82% statements, 99.16% functions, 94.25% branches — enforced in CI (95/95/95/90 floors) |
| Marketing site | Vitest + React Testing Library | 2 | — |

The integration suite runs the real Express app against a real in-memory MongoDB **replica set** (transactions need one) and includes:
- **Concurrency**: 20 simultaneous buys against a balance that covers 7 → exactly 7 fill; 10 simultaneous sells → no overselling; concurrent first buys → one holding
- **Idempotency**: retries and simultaneous duplicate requests execute once; key reuse for a different order → 422
- **Security regressions**: client-supplied prices can't set the fill price; invalid login input → 400 (not 500); login codes are single-use and expire
- **Rate limiting** across two app instances sharing one MongoDB counter; per-user limits that don't throttle other users on the same IP
- **Cross-user isolation**: another user's order id is a 404 indistinguishable from a missing one; portfolio analytics only ever see the caller's data
- **Cache behaviour** end to end: hit, miss, invalidation after commit, Redis outage fallback
- **Real-time**: a real Socket.IO client receives the snapshot on connect and on each tick

"API layer" = `app.js`, `realtime.js`, `controllers/`, `middlewares/`, `routes/`, `model/`, `schemas/`, `utils/`. Excluded: `index.js` and `api/index.js` (process bootstrap only).

```bash
cd backend
npm test                            # unit tests
npm run test:integration:coverage   # integration tests + coverage thresholds
```

## 📈 Redis cache benchmark

`backend/bench/cache-benchmark.js` measures the cache with the **same seeded workload twice** (cache OFF, then ON): 50 concurrent users × 20 dashboard page loads (the 4 parallel requests the dashboard really makes), one trade every 5 loads. MongoDB reads are **counted** from the driver's command-monitoring events, not estimated.

The canonical numbers come from the CI `benchmark` job (real `redis:7` service container): see the job summary page and the `cache-benchmark-results` artifact.

```bash
cd backend
REDIS_URL=redis://localhost:6379 npm run bench
```

**Result** (CI run [46162347794](https://github.com/RajArman/AlphaTrade/actions/runs/46162347794), 2026-11-28, `redis:7.4.12`, 4-vCPU GitHub runner):

| | Cache OFF | Cache ON |
|---|---|---|
| MongoDB reads (median of 3 repeats) | 7,200 | 4,793 |
| Reads per page load | 7.2 | 4.79 |
| Cache hit rate | — | 80.2% |

**MongoDB reads cut by 33.4%** (range across repeats 33.3–33.4%).

- **Why not more:** 4 of the 7.2 reads per page load are the auth middleware's user lookup. It is deliberately not cached, so a deleted user loses access immediately. So 41.7% is the most this cache could ever save on this workload. The rest of the gap is the invalidation after each trade (1 trade per 5 page loads).
- **Latency:** median (p50) latency of the cached endpoints fell by about 17–18 ms (≈17%), for example `/allHoldings` from 102.9 to 85.3 ms. p95 was mixed.
  - Absolute latency differs between CI machines, so treat it as indicative.
  - MongoDB is in-memory on the same runner here, which understates what a network database round trip would save.
- **Rate limiting** is skipped during the benchmark (`NODE_ENV=test`). This doesn't change the read counts: the measured page-load GETs aren't rate-limited in production either, and a limiter's counter update is a write.

## ⚙️ CI Pipeline

A GitHub Actions workflow (`.github/workflows/ci.yml`) runs on every push and pull request targeting `main` (and on demand):

- **backend-unit** — 112 unit tests with coverage
- **backend-integration** — 139 integration tests; fails if API-layer coverage drops below the thresholds
- **benchmark** — Redis cache benchmark against a `redis:7` service container (not on PRs)
- **dashboard** — install, lint, production build
- **frontend** — install, run tests, lint, production build

This is CI only — it does not deploy anything.

## 🚀 Getting Started

### Prerequisites

- Node.js 22+
- A MongoDB connection string (a replica set, e.g. MongoDB Atlas — transactions require one)
- Redis connection string (optional — the app runs without it)

### Installation

```bash
git clone https://github.com/RajArman/AlphaTrade.git
cd AlphaTrade

cd backend && npm install
cd ../dashboard && npm install
cd ../frontend && npm install
```

### Environment Variables

**`backend/.env`** (see `backend/.env.example`):

```env
PORT=3002
MONGO_URL=your_mongodb_connection_string
TOKEN_KEY=your_jwt_secret_key
REDIS_URL=your_redis_connection_string
NODE_ENV=development
```

`TOKEN_KEY` is required. `REDIS_URL` is optional — caching is skipped and the app falls back to MongoDB if it's unset or unreachable.

**`dashboard/.env`** (see `dashboard/.env.example`) — optional, both have working defaults:

```env
VITE_API_URL=https://your-backend-url.example.com
VITE_SOCKET_URL=http://localhost:3002
```

### Running the Application

```bash
# Backend (HTTP API + Socket.IO price stream)
cd backend
npm start

# Dashboard
cd dashboard
npm run dev

# Marketing site
cd frontend
npm run dev
```

## 🔌 API Overview

**Auth** (`/auth`)
- `POST /signup`, `POST /login` — rate-limited, Zod-validated; set an httpOnly cookie and return a one-time `loginCode`
- `POST /exchange` — redeem a `loginCode` (single-use, 60 s) for a session token
- `GET /me` — returns the authenticated user
- `POST /logout`

**Market data** (public)
- `GET /prices` — current simulated price of every listed symbol (polling fallback for the Socket.IO stream)
- `GET /prices/:symbol` — one symbol's current price (case-insensitive; 404 if not listed)

**Trading** (JWT-protected)
- `GET /dashboardSummary` — portfolio value and P&L at live prices, wallet balance
- `GET /allHoldings`, `GET /allOrders` — Redis-cached per user
- `POST /newOrder` — market buy `{ name, qty, price? }` (`price` = the price the user saw; optional `Idempotency-Key` header)
- `POST /sellOrder` — market sell, same shape
- `GET /orders/:id` — one of the caller's orders (404 for anyone else's)
- `GET /portfolio/allocation` — each holding's share of the portfolio and of the account (stocks + cash) at live prices
- `GET /portfolio/performance` — total return vs the opening balance, split into realised P&L (replayed from order history) and unrealised P&L, overall and per symbol

Order routes are limited to 30 requests/min per user; `/orders/:id` and `/portfolio/*` to 60/min per user (MongoDB-backed, so the limits hold across serverless instances). 15 endpoints in total.

## 🧠 Engineering Highlights

- **Server-authoritative pricing that works on serverless** — the price is a pure function of (symbol, 3-second tick), so every Vercel instance, the Socket.IO stream and the polling endpoint agree without shared state; the server fills at that price with slippage protection
- **Atomic, concurrency-safe trade execution** — transactions plus conditional `findOneAndUpdate` filters (`balance ≥ cost`, `qty ≥ sold`); concurrent orders by one user conflict on the user document and are retried by `withTransaction`. Verified with simultaneous-request tests and a mutation check (removing the balance guard makes the overdraft test fail)
- **Idempotent orders** — partial unique index on `{ user, idempotencyKey }`; a racing duplicate aborts and returns the winner's result
- **Money without float drift** — balances updated with an update pipeline and `$round` inside MongoDB
- **No JWT in URLs** — cross-domain login handoff via hashed, single-use, TTL-expiring codes
- **Rate limiting that works on serverless** — express-rate-limit backed by an atomic MongoDB counter
- **Cache with a real fallback path** — injectable client, invalidation only after commit, prices never cached; hit/miss/outage tested end to end
- **Measured, not claimed** — read reduction comes from a reproducible benchmark that counts MongoDB commands

## 👨‍💻 Author

**Arman Raj**
B.Tech Electronics & Communication Engineering, Birla Institute of Technology, Mesra

GitHub: [github.com/RajArman](https://github.com/RajArman)
LinkedIn: [linkedin.com/in/arman-raj](https://linkedin.com/in/arman-raj)
