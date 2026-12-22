# Cross-repo contract fixtures

Backend-generated response fixtures for the WallSync client
contract. **Never hand-edit these JSON files** — they are
produced by running the real backend handlers
(`src/index.js` via `app.request`, real aggregation and colour
extraction; provider HTTP stubbed at the fetch boundary with
provider-shaped Artic payloads, KV faked in memory).

Regenerate after any response-shape change:

```sh
npm run fixtures:contract
```

`test/contract-fixtures.test.js` regenerates in memory and
fails if the committed files drift from the handlers. Only
`meta.timestamp` and `license.verifiedAt` are normalized to a fixed placeholder.

## Frontend copy path

Copy the `*.json` files in this directory to the WallSync app
repo at:

```
__tests__/fixtures/contract/
```

and assert the client parser/append logic against them there.
Regenerate here first, then copy — the backend copy is the
source of truth.

## Scenarios

- `feed-partial.json` — provider fails after items collected:
  `partial: true`, `providerWarnings`, resumable `nextCursor`.
- `cache-partial.json` — repeat request served from cache with
  partial + warnings preserved, stored under the short TTL
  (recorded in the fixture's `cache` field).
- `refresh.json` — `refresh=1` bypasses the page-cache read
  and stores the fresh page under the same v6-namespaced key
  (recorded in the fixture's `cache` field); the plain repeat
  after it serves the refreshed page from cache.
- `empty-budget.json` — colour-extraction budget spent with
  zero matches: empty `data`, `stopReason: "budget"`,
  `hasMore: true`, cursor advances append.
- `photographer.json` — photographer page 1 + cursor
  continuation page 2 (disjoint, fingerprint-bound cursor).
- `oversized-cursor-error.json` — cursor past
  `limits.maxCursorLength` (8192 inline limit): 400
  `CURSOR_TOO_LARGE` with a recoverable restart signal.
- `all-providers-failed.json` — every provider down, nothing
  collected: `allProvidersFailed: true`,
  `stopReason: "provider-failure"`, `hasMore: false`,
  `nextCursor: null`, no `partial` flag (retry the same
  request; not progress, not a partial success).
- `cursor-expired.json` — expired KV token cursor: 400
  `CURSOR_EXPIRED`, `error.details.action: "restart-feed"`.
- `cursor-store-unavailable.json` — KV read failure resolving
  a token cursor: 503 `CURSOR_STORE_UNAVAILABLE`,
  `error.details.action: "retry"` (keep the cursor).
