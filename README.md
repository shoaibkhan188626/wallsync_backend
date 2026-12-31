# WallSync Backend

Cloudflare Worker (Hono) aggregating wallpaper providers — NASA,
Openverse, Wikimedia Commons, Unsplash, Art Institute of Chicago,
iNaturalist, Smithsonian Open Access, the WallSync AI pack,
Wallhaven and NexWall (gaming/anime), and Pixabay (abstract/art
illustrations, key-gated)
(Shoaib's own AI-generated gaming/anime/abstract wallpapers, served
from a hosted manifest) — into one normalized,
licence-checked feed for the WallSync app.

## Routes

| Route | Notes |
|---|---|
| `GET /health` | `{ status: "ok" }` |
| `GET /v1/discover?category=&provider=&page=&pageSize=&seed=&tone=&color=&cursor=&refresh=` | Popular feed, or category feed |
| `GET /v1/search?q=&category=&provider=&page=&pageSize=&tone=&color=&cursor=&refresh=` | Search; `q` or category required |
| `GET /v1/photographers/:provider/:id/wallpapers?page=&pageSize=&cursor=&refresh=` | One photographer's works (see below) |
| `GET /v1/config` | Client contract: providers, categories, tones, colours, limits |
| `GET /v1/wallpapers/:provider/:id` | One catalogued wallpaper by external id (404 if never seen) |
| `POST /v1/wallpapers/:provider/download` | Download tracking (provider-dependent) |

GET responses carry `Cache-Control: public, max-age=300,
stale-while-revalidate=900` and a content `ETag` (304 on
`If-None-Match`); partial and all-providers-failed pages get
only `max-age=15`, matching their short KV cache TTL, so a
degraded page is never served as complete for long.

Responses: `{ ok, data: [...], meta: { page, pageSize, count, hasMore, nextCursor, stopReason, cached } }`;
there is no invented `total`. Feed meta always carries
the provider contract — `providersAttempted` and `providersFailed`
(provider id arrays; a backfill failure after items were collected
is a `providerWarnings` partial, not a failed provider) and
`allProvidersFailed` — so clients can tell an honest empty result
from a total provider outage.

Pagination is continuation-based: every feed response carries
`meta.nextCursor`, an opaque cursor encoding per-provider
consumed offsets and the deferred queue (museum-cap excess,
tone matches past the page, colour-unexamined candidates).
Pass it back as `?cursor=` (same query/filters/pageSize) and the
next page resumes exactly where the previous stopped — deferred
items lead it, nothing repeats or is skipped while provider
order is stable. `page` without a cursor still works (segments
are simulated in-request over the same state), but cursor
following is the exact path and bypasses the page cache. A
malformed cursor, or one minted for a different
query/filter/pageSize (photographer cursors also bind provider
+ photographer id), is a 400 `INVALID_CURSOR`, never a silent
restart. Inline cursors are capped at 8KB:
`limits.maxCursorLength` / `limits.inlineCursorMaxLength` in
`/v1/config` (8192) is the single source validation and
minting share, and minting never emits longer — continuation
state past 8KB inline is stored whole server-side (KV,
`limits.cursorStateTtlSeconds`, seen hashes preserved, never
shed to fit) behind a short opaque token cursor. A client
cursor past the limit is a distinct 400 `CURSOR_TOO_LARGE`;
an expired token cursor is 400 `CURSOR_EXPIRED`; both carry
`error.details: { recoverable: true, restart: true,
retryable: false, action: "restart-feed" }` — discard the
cursor and restart from page 1. A KV read failure resolving
a token cursor is instead 503 `CURSOR_STORE_UNAVAILABLE`
with `{ restart: false, retryable: true, action: "retry" }`
(and `Retry-After`): keep the cursor and retry the same
request — never read as expiry, an empty page, or a restart.
`meta.stopReason` says why
probing stopped: `exhausted` (every provider proved empty and
queues drained; `hasMore: false`, `nextCursor: null`),
`depth-limit` (page filled or per-request probing bound
reached), `deadline` (aggregation deadline cut
probing/classification; `partial`), `budget` (remote
colour-extraction budget spent with candidates still
unexamined; `partial`), `cursor-too-large` (state exceeded
the 8KB inline limit and server-side token storage was
unavailable; `partial`, `hasMore: false`, explicit — never
silent truncation), or `provider-failure` (every attempted
provider failed outright and nothing was collected: NOT
progress and NOT a partial success — no `partial` flag,
`hasMore: false`, `nextCursor: null`, segment does not
advance; retry the same request/cursor, do not append).
Depth-limit/deadline/budget pages that made progress keep
`hasMore: true` with a cursor that resumes probing —
including empty budget pages that examined candidates, so
append advances instead of sticking. Partial semantics are
identical fresh and cached: `partial` means items were
collected but the page was cut short (deadline/backfill/
budget/provider warning); short/empty/failed pages affect
only the cache TTL, never the flag. Partial/short/empty/
failed pages are cached only briefly with the exact
`partial` flag, `providerWarnings`, provider contract and
`stopReason` preserved, and a degraded result never
overwrites a complete cached page for the same key (a
complete result always upgrades a cached partial). A
page-cache KV read failure falls through to fresh provider
data (never an empty page); only authoritative cursor-state
reads fail as the 503 above. Page-cache keys are namespaced
`v6:` (`PAGE_CACHE_NAMESPACE`, one constant — bump it to
invalidate every cached feed page). `refresh=1` (or
`refresh=true`) on discover/search/photographer bypasses the
page-cache read for pull-to-refresh and still stores the
fresh page under the same key; `refresh=0`/`false` is an
explicit no-refresh and any other value is a 400
`INVALID_REFRESH`. Cursor requests bypass both read and
store, as before.
Cross-repo contract fixtures generated from these handlers
live in `test/fixtures/contract/` (`npm run
fixtures:contract`); copy them to the app repo's
`__tests__/fixtures/contract/`. Relevance- and
tone-filtered pages probe deeper provider pages to fill the
page (or before returning an empty search) instead of
discarding surplus matches. Search
relevance is judged by the backend, including multilingual query
tokens and app-category matching; the museum-provider cap in the
popular All feed is a share of the assembled page and, on filtered
requests, is applied after the tone/colour filter. Items already
collected when the aggregation deadline cuts a provider are
returned as a partial page, not dropped. Errors: `{ ok: false, error: { code, message, details? } }`.

`provider` selects a single provider (`all` = every configured
provider) and composes with `category`/`seed`/`tone`/`color`; it is
part of the cache key. Aggregation has a ~4.5s overall deadline:
providers that have not answered by the cutoff are dropped (fetch
aborted) and colour extraction classifies what fits in the
remaining budget, so a slow provider yields an honest partial page
— `meta.partial: true`, `meta.providerWarnings` naming dropped
providers, cached only briefly — instead of blowing the app's
request timeout. Once a full page is already in hand, slow
stragglers are cut early (~2.5s unfiltered, ~1.5s filtered) and
resume via the cursor on the next page. Complete cached pages
stale-while-revalidate (feed fresh 900s + stale 3600s, search
600s + 1800s; `meta.stale: true` while one coalesced background
refresh runs; degraded pages never stale-serve; a failed or
degraded background refresh backs that key off for 20s while the
stale page keeps serving; legacy timestamp-less cache entries
expire and are replaced instead of serving fresh indefinitely;
a degraded background store never downgrades a newer or complete
page in the isolate cache or KV), and concurrent
identical cache misses share one aggregation. Known limitation
(WS55, documented not fixed): a feed/photographer page can
stale-serve up to 4500s after it was stored (900s fresh + 3600s
stale), but token-cursor state in KV lives only
`CURSOR_STATE_TTL_SECONDS` (3600s). A stale page served late in
that window can therefore hand out a `meta.nextCursor` whose
state has already expired; following it returns the documented
400 `CURSOR_EXPIRED` and the client restarts from page 1 (it
never silently restarts or duplicates). Search pages are
unaffected (600s + 1800s < 3600s), as are inline cursors, which
carry their state with them. Provider fetches
retry once on 5xx and on a short-Retry-After 429 only, never on
timeout; a longer 429 starts an isolate-local provider cooldown
(fail fast as a partial page) instead of retrying into the limit —
a concurrent in-flight success does not cancel an active
cooldown, and a shorter concurrent cooldown never overwrites a
longer one. NASA items serve the payload's canonical
(~orig) rendition as `originalUrl`/`downloadUrl` and ~medium as
`previewUrl`.

Photographer identity: every wallpaper carries
`source.photographerInfo = { id, name, profileUrl, avatarUrl, support }`
(additive; `source.photographer` is unchanged). `support` is `api`
when the provider can filter by that identity (Unsplash username,
iNaturalist user id/login, Artic `artist_id`, Openverse `creator=`),
`search` when works are found by searching the credited name and
post-filtering to exact matches (NASA photographer/center, Wikimedia
artist, Smithsonian artist/data source, plus name-only payloads from
Unsplash/Artic), or `unsupported` when there is no usable identity
(`id: null`). `avatarUrl`/`profileUrl` come from the provider
payload only and are `null` when it supplies none. The works route
takes that `id` back (URL-encoded) and returns
`data: { items, page, pageSize, hasMore, nextCursor, stopReason, photographer }`
(pagination and photographer mirrored in `meta`), through the same
continuation cursor, quality gate,
licence fail-closed rules, backfill and ~4.5s deadline as the feeds.
Unknown provider is a 400; an unsupported identity is a 200 empty
page with `support: "unsupported"`.

Validation: `provider` ∈ `all|nasa|openverse|wikimedia|unsplash|artic|inaturalist|smithsonian|wallsync-ai`,
`category` ∈ `all|nature|architecture|space|automotive|wildlife|travel|cinematic|abstract|gaming|anime`,
`tone` ∈ `all|dark|amoled`, `color` ∈ `black|white|red|orange|yellow|green|blue|purple|pink`,
`page` 1–100, `pageSize` 6–40, `q` ≤ 100 chars, `cursor` opaque
≤ `limits.maxCursorLength` (8192) chars from a previous
`meta.nextCursor` (past that: 400 `CURSOR_TOO_LARGE`). Invalid
input is a 400.

Tone/colour filters: absent `tone` (or `tone=all`) and absent `color`
mean unfiltered. When either filter is active the backend overfetches
a 4x provider pool, lazily extracts each candidate's real colour, and
returns only matches (tone AND color); unknown colours are excluded
and a rare colour probes deeper provider pages to fill the page
before honestly returning a short one. Only remote thumbnail
extractions count against the per-request extraction budget (24);
provider-supplied and isolate/KV-cached colours classify for free.
When the budget is spent the page returns partial with
`stopReason: "budget"` and the unexamined candidates ride the
continuation cursor, so the next request resumes classifying them
instead of re-spending budget on the cached prefix.
`metadata.dominantColor` is either provider-supplied (Unsplash
`color`) or extracted server-side as the mean colour of a small
provider thumbnail (JPEG via jpeg-js, PNG via DecompressionStream;
https-only, 3s timeout, 512KB cap) — or `null` when unknown. It is
never a hardcoded placeholder. Extraction only runs for filtered
requests, so unfiltered items usually carry `dominantColor: null`
(Unsplash excepted); extracted colours are cached per wallpaper id
(isolate memory, plus KV for 7 days when the `CACHE` binding exists).
Thresholds: `dark` = relative luminance ≤ 0.15, `amoled` = luminance
≤ 0.04 with low chroma; colour buckets are hue ranges with a
saturation floor, pink is light red/magenta, and achromatic colours
only match `black`/`white`. See `src/modules/color/`.

Rate limit: 60 requests/minute/IP on `/v1/*` (in-memory per isolate;
move behind KV when bindings exist). CORS is off by default (native
app); set `CORS_ALLOWED_ORIGINS` (comma-separated) for browser origins.

## Licensing & quality

Fail closed: only verified commercially-usable, redistributable
licences pass (CC BY/BY-SA, CC0, public domain, NASA, Unsplash).
NC/ND/GFDL/unknown are rejected. Portrait only (square rejected),
minimum 720×1080 when dimensions are known; unknown dimensions are
never fabricated. Categories are word-boundary classified into the
app's 10 categories; an explicit category is added only when the
classifier matched it or the provider query was derived from it.

## Develop

```powershell
npm install
npm test
npx wrangler dev
```

Secrets go in `.dev.vars` (gitignored — never commit it):

```
UNSPLASH_ACCESS_KEY=...
PIXABAY_API_KEY=   # abstract/art illustrations (free key)
NEXWALL_API_KEY=   # optional; demo endpoint used without it
WALLHAVEN_API_KEY= # optional; SFW search is keyless
SMITHSONIAN_API_KEY=...
```

Both key-gated providers (Unsplash, Smithsonian) no-op when their
key is absent; aggregation carries on with the rest. The WallSync AI
pack is likewise env-gated: set `AI_PACK_MANIFEST_URL` (Worker var or
secret) to the hosted pack manifest (e.g. GitHub Pages
`manifest.json` beside the images) and the `wallsync-ai` provider
serves it through the same quality gate; unset, `/v1/config` reports
it unavailable. Gaming/anime category feeds search illustration-led
queries (`video game art`, `anime illustration`) and Openverse relaxes
its `categories=photograph` filter to illustration/digitized artwork
for them, licence filters unchanged; the gaming feed aggregates only
Openverse, WallSync AI and Unsplash, because other providers' gaming
yield is franchise IP or museum board-game prints. The Smithsonian
key is free from [api.data.gov](https://api.data.gov/signup/) (the
same key works for the Smithsonian Open Access API). Openverse
works anonymously but at tiny limits (20/min, 200/day per IP, and
Workers share egress IPs, so it 429s in production); register a
free Openverse application and set `OPENVERSE_CLIENT_ID` /
`OPENVERSE_CLIENT_SECRET` and the adapter exchanges them for a
Bearer token automatically (verified-email apps get far higher
limits). Register with one POST (PowerShell):

```powershell
Invoke-RestMethod -Method Post -Uri https://api.openverse.org/v1/auth_tokens/register/ -ContentType 'application/json' -Body '{"name":"WallSync","description":"WallSync wallpaper app backend - licence-filtered wallpaper discovery","email":"YOUR_EMAIL"}'
```

Save the returned `client_id` / `client_secret` (shown once),
click the verification link Openverse emails you, then set both as
Worker secrets (below). Art Institute of Chicago and iNaturalist
are keyless; Art Institute images are served through this
Worker's `/img/artic/<image_id>/<width>.jpg` proxy because AIC's
IIIF host 403s the app's User-Agent. Note iNaturalist search is
taxon-oriented (`taxon_name`): animal/plant names work, generic
wallpaper words return little.

## Deployment (Cloudflare, run by the account owner)

Nothing is deployed yet: `wrangler.toml` still contains placeholder
IDs (`YOUR_D1_DATABASE_ID` / `YOUR_KV_NAMESPACE_ID`) with the
`[[d1_databases]]` / `[[kv_namespaces]]` bindings commented out, and
cache/catalog upsert no-op until the bindings exist. Do not invent
IDs or a production URL — both come from your own Cloudflare account
during the steps below.

Prerequisites: Node/npm, this repo checked out, and a Cloudflare
account. From the backend folder in Windows PowerShell:

```powershell
npm install
npx wrangler login
# Dry run first: prints the exact plan, changes nothing.
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\deploy.ps1 -WhatIf
# Real run:
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\deploy.ps1
```

`-ExecutionPolicy Bypass` applies to that one process only.
`scripts/deploy.ps1` (PowerShell 5.1, stops at the first error,
safe to re-run) then:

1. Checks `wrangler whoami` — confirm it shows the account that
   should own WallSync. With multiple accounts, set
   `$env:CLOUDFLARE_ACCOUNT_ID` before running so Wrangler does not
   have to ask.
2. Reuses the D1 database `wallsync-db` and KV namespace
   `WALLSYNC_CACHE` if they already exist, otherwise creates them
   (`wrangler d1 create` / `wrangler kv namespace create`). If
   Wrangler asks to add a binding to `wrangler.toml` on your behalf,
   answer **No** — the script patches the file itself and a second
   block would duplicate the binding.
3. Patches `wrangler.toml`: real IDs in place of the placeholders,
   both binding blocks uncommented. IDs are not secrets — commit the
   updated file afterwards.
4. Applies the schema remotely: `npm run db:init:remote`
   (`wrangler d1 execute wallsync-db --remote --yes
   --file=./schema.sql`; `CREATE ... IF NOT EXISTS`, so re-running
   does not drop data).
5. Prompts for the provider secrets via `wrangler secret put`
   (`UNSPLASH_ACCESS_KEY`, then `SMITHSONIAN_API_KEY` — free from
   [api.data.gov](https://api.data.gov/signup/)). You type each value
   at Wrangler's prompt; it is never echoed, stored in a file, or
   put on a command line. Each is skipped if already set (re-run
   with `-UpdateSecret` to rotate, or `-SkipSecret` to leave both
   key-gated providers disabled — their adapters no-op without
   keys). If Wrangler offers to create the Worker before setting a
   secret, answer **Yes**; the deploy replaces that placeholder and
   keeps the secrets.
6. Deploys (`npm run deploy`), prints the
   `https://wallsync-api.<your-subdomain>.workers.dev` URL, tries
   `GET /health`, and prints the frontend next step.

Manual equivalent, if you prefer not to use the script:

```powershell
npx wrangler login
npx wrangler d1 create wallsync-db
npx wrangler kv namespace create WALLSYNC_CACHE
# Paste the returned IDs over the placeholders in wrangler.toml and
# uncomment the [[d1_databases]] / [[kv_namespaces]] blocks.
npm run db:init:remote
npx wrangler secret put UNSPLASH_ACCESS_KEY
npx wrangler secret put SMITHSONIAN_API_KEY
npx wrangler secret put OPENVERSE_CLIENT_ID
npx wrangler secret put OPENVERSE_CLIENT_SECRET
npm run deploy
```

After deploying, point the app at the Worker — in the **frontend**
repo, `src/config/api.js`:

```js
export const PRODUCTION_API_BASE_URL =
  'https://wallsync-api.<your-subdomain>.workers.dev';
```

replacing the `https://YOUR-WALLSYNC-API.example.com` placeholder,
then commit and build the release app. Verify with
`Invoke-RestMethod https://wallsync-api.<your-subdomain>.workers.dev/health`
(expect `{ status: "ok" }`).

## Release signing (frontend app)

The Android release build reads its upload-key settings from Gradle
properties — `android/app/build.gradle` uses them only when
`WALLSYNC_UPLOAD_STORE_FILE` is set, and otherwise falls back to
debug signing for local testing only. Never upload a debug-signed
build to a store, and never commit a keystore or its passwords (this
repo's `.gitignore` blocks `*.keystore` / `*.jks` as a backstop).

1. Create the upload keystore once, outside any repo, and back it up
   somewhere safe (losing it or its passwords means you cannot ship
   updates signed with the same key). `keytool` ships with the JDK /
   Android Studio's bundled JBR; add it to `PATH` if needed:

   ```powershell
   keytool -genkeypair -v `
     -keystore "$env:USERPROFILE\wallsync-upload.keystore" `
     -alias wallsync-upload -keyalg RSA -keysize 2048 -validity 10000
   ```

   It prompts for the store/key passwords and your name/org details.
   Store the passwords in your password manager, not in a file in a
   repo.

2. Put the properties in your **user** Gradle properties file,
   `%USERPROFILE%\.gradle\gradle.properties` — not the repo's
   `android/gradle.properties`. Use forward slashes in the path:

   ```properties
   WALLSYNC_UPLOAD_STORE_FILE=C:/Users/<you>/wallsync-upload.keystore
   WALLSYNC_UPLOAD_STORE_PASSWORD=<store password>
   WALLSYNC_UPLOAD_KEY_ALIAS=wallsync-upload
   WALLSYNC_UPLOAD_KEY_PASSWORD=<key password>
   ```

3. Build the release artifact from the frontend repo's `android`
   folder, e.g. `.\gradlew.bat bundleRelease` (Play Store AAB) or
   `.\gradlew.bat assembleRelease` (APK), and confirm it is signed
   with the upload key (not `androiddebugkey`) before uploading,
   e.g. with `apksigner verify --print-certs <apk>` from the Android
   SDK build-tools.

## Architecture notes

- `src/modules/providers/createProvider.js` — adapter factory:
  shared `fetchJson` (timeout, one retry on 5xx/short 429,
  429 cooldown fail-fast) and `buildWallpaper` (candidate shape + quality gate).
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
