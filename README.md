# WallSync Backend

Cloudflare Worker (Hono) aggregating wallpaper providers — NASA,
Openverse, Wikimedia Commons, Unsplash — into one normalized,
licence-checked feed for the WallSync app.

## Routes

| Route | Notes |
|---|---|
| `GET /health` | `{ status: "ok" }` |
| `GET /v1/discover?category=&provider=&page=&pageSize=` | Popular feed, or category feed |
| `GET /v1/search?q=&category=&provider=&page=&pageSize=` | Search; `q` or category required |
| `POST /v1/wallpapers/:provider/download` | Download tracking (provider-dependent) |

Responses: `{ ok, data: [...], meta: { page, pageSize, count, hasMore, cached } }`.
`hasMore` is true only when more items were in hand than the page
returned; there is no invented `total`. Errors:
`{ ok: false, error: { code, message } }`.

Validation: `provider` ∈ `all|nasa|openverse|wikimedia|unsplash`,
`category` ∈ `all|nature|architecture|space|automotive|wildlife|travel|cinematic|abstract`,
`page` 1–100, `pageSize` 6–40, `q` ≤ 100 chars. Invalid input is a 400.

Rate limit: 60 requests/minute/IP on `/v1/*` (in-memory per isolate;
move behind KV when bindings exist). CORS is off by default (native
app); set `CORS_ALLOWED_ORIGINS` (comma-separated) for browser origins.

## Licensing & quality

Fail closed: only verified commercially-usable, redistributable
licences pass (CC BY/BY-SA, CC0, public domain, NASA, Unsplash).
NC/ND/GFDL/unknown are rejected. Portrait only (square rejected),
minimum 720×1080 when dimensions are known; unknown dimensions are
never fabricated. Categories are word-boundary classified into the
app's 8 categories; an explicit category is added only when the
classifier matched it or the provider query was derived from it.

## Develop

```powershell
npm install
npm test
npx wrangler dev
```

Secrets go in `.dev.vars` (gitignored — never commit it):
`UNSPLASH_ACCESS_KEY=...`

## D1 / KV setup (optional, currently disabled)

Cache and catalog upsert no-op until bindings exist. To enable:

```powershell
npx wrangler d1 create wallsync-db
npx wrangler kv namespace create WALLSYNC_CACHE
npm run db:init:remote
```

Paste the returned IDs into `wrangler.toml` and uncomment the
`[[d1_databases]]` / `[[kv_namespaces]]` blocks.

## Architecture notes

- `src/modules/providers/createProvider.js` — adapter factory:
  shared `fetchJson` (timeout, one retry on 429/5xx, capped
  Retry-After) and `buildWallpaper` (candidate shape + quality gate).
  Each adapter declares only URL building, item extraction, mapping,
  and genuine overrides.
- Live proxy vs scheduled ingestion: currently live aggregation with
  KV caching (empty results cached 120s). Scheduled ingestion into a
  curated D1 catalog would give stable pagination, pre-verified
  licences and no per-request provider latency, at the cost of
  freshness and a cron pipeline. Decision pending; D1 schema already
  supports it.
- Unsplash: product/licensing status and download-tracking behaviour
  are a reserved decision, intentionally unchanged by refactors.
