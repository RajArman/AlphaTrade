# Deploying the upgrade: database and rollout notes

Mongoose builds the schema indexes automatically when the API connects (`autoIndex`, the default). So the
first production start of this version creates the indexes below on the live database.

## Index changes

| Collection | Index | Risk | Before deploying |
|---|---|---|---|
| `holdings` | `{ user: 1, name: 1 }` **unique** | **Fails to build if any user already has two holding documents for one stock** (the old buy path could create them under concurrency). Mongoose logs the error and the app keeps running, **without** the index | Run the duplicate check below; merge duplicates first |
| `orders` | `{ user: 1, createdAt: -1 }` | None (non-unique). One-time build cost proportional to the collection size | — |
| `orders` | `{ user: 1, idempotencyKey: 1 }` unique, partial (`idempotencyKey` is a string) | None: existing orders have no key, so they are outside the index | — |
| `logincodes` (new) | `codeHash` unique; TTL on `expiresAt` | None (new, empty collection) | — |
| `ratelimithits` (new) | TTL on `resetAt` | None (new, empty collection) | — |

Duplicate-holdings check (mongosh, read-only):

```js
db.holdings.aggregate([
  { $group: { _id: { user: "$user", name: "$name" }, n: { $sum: 1 }, ids: { $push: "$_id" } } },
  { $match: { n: { $gt: 1 } } },
])
```

An empty result means the unique index will build. For any result: combine the documents into one
(`qty` = the sum; `avg` = the quantity-weighted average), delete the rest, then deploy.

## Data notes

- **Legacy balances:** users created before the `balance` field existed are backfilled to the starting balance on
  their first trade (`backfillLegacyBalance` in `app.js`).
- **Old order history:** orders placed before this version may carry client-supplied prices (the bug this version
  fixes). They stay in the history, and `GET /portfolio/performance` replays them as recorded. Sells that the history
  can't account for are reported as `unmatchedSellQty` instead of being guessed.

## Rollout order

Deploy **all three apps together**: API, dashboard and marketing site. The login handoff changed: the marketing site
now redirects with a one-time `?code=` instead of `?token=`. A mismatched pair breaks login:
- an old marketing site with a new dashboard → no code to redeem;
- a new marketing site with an old dashboard → the dashboard looks for `token`.

## Rollback

The previous version runs against the new indexes:
- it never sends an `Idempotency-Key`, so it stays outside the partial index;
- a concurrent duplicate holding insert now fails with a duplicate-key error instead of silently creating a
  duplicate.

Rolling back also requires rolling back all three apps together, for the same login-handoff reason.

## Preview deployments

Each app's `vercel.json` has `git.deploymentEnabled["upgrade/alphatrade"] = false`. Pushing that branch therefore
creates no Vercel Preview. A preview API would probably start with production environment variables, and so build the
indexes above on the live database before this checklist was done. Remove the entry when you want previews for that
branch again.
