# Model pricing maintenance

TokenBoard now maintains a server-side model price catalogue. The Worker reads a bounded,
machine-readable snapshot from `models.dev`, validates every provider record, and stores the
result in D1. Each row keeps the provider documentation URL supplied by the source, the source URL,
source update date, complete normalized price object, and fetch time.

## Sources and trust boundary

The machine-readable source is:

- <https://models.dev/api.json>

The catalogue accepts every provider exposed by the source as long as it has an HTTPS `doc` URL.
This includes OpenAI, Anthropic, xAI, DeepSeek, Alibaba, Zhipu, Moonshot, MiniMax, Tencent,
SiliconFlow and other domestic or hosted providers. The stored provider URL is the source-supplied
documentation link and is validated to reject credentials, localhost, non-routable
or shared IPv4 ranges, IPv6 loopback/unspecified/private/link-local targets, and local hostnames.
These HTTPS and SSRF checks protect the fetch boundary but do not independently verify that the
provider owns the linked domain.

`models.dev` is a maintained registry, not a provider-owned API. It is used for discovery and
change detection; the stored provider URL is the human verification path. The Worker refuses an
unapproved source host, malformed provider/model IDs, missing provider documentation, unknown
price value types, and responses larger than 16 MiB. A row is retained only when it has numeric
input and output token prices; modality-only rows without both token prices are omitted. Image,
audio, embedding and other modality rows remain available when they also expose those numeric
token prices. Missing or zero context limits are stored as `0` instead of inventing a context size.
A failed sync never clears or partially replaces the last successful catalogue. The diff publish
is a single transactional batch up to the D1 statement limit; only a single sync removing 4,705 or
more models (45% of the 10,431-entry catalogue measured 2026-12-29 — re-count it with the command in
"Sync size guards" item 1) would split it, and any later
sync converges on whatever landed. A stored row whose content no longer parses is treated as changed and
overwritten by the next publish, so one corrupt row cannot wedge the sync; only an unreadable
primary key, which the diff cannot name, still fails closed.

The service stores prices in USD per one million tokens. The original normalized `pricing_json`
keeps provider-specific tiers, including OpenAI's 272,000-token long-context tier, instead of
flattening it into an incorrect 128k or 200k threshold. Antigravity sources remain cost-unavailable;
their `costUsd: 0` value is not a free-price entry.

A model the catalogue does not list is a second, different unknown: the collector marks the
snapshot `unpriced: true` and prices it at `costUsd: 0` unless the report itself states a partial
cost (which is kept), and the ingest stores that marker per device row and as the OR over the
deduped rows in `daily_usage_summary`. The marker means "`costUsd`
covers only the priced part (possibly nothing)", so a non-zero cost may accompany it — a hook run
that merges a cached share priced under an older catalogue with a fresh priced share reports both.
Every surface keeps that distinction: model rows show `未定价` for a fully unpriced row (or the
priced figure with `部分用量未计入` when both parts exist), aggregates keep their priced figure and
add a notice that unpriced usage is not included, the CSV blanks the cost of a fully unpriced row
and sets its appended `unpriced` column (`cost_available` stays source-level), and the public card
marks the metric and adds its own footnote. A `$0` price row (a genuinely free model) carries no marker and still reads as `$0.00`.

## Worker service

The production Wrangler configuration enables the sync job every 24 hours. The existing 15-minute
Worker Cron trigger invokes the job, but the D1 state row enforces the interval and a 10-minute
ownership lock. Concurrent Worker instances cannot overwrite each other's result. This is a
server-side D1 update path; it does not create GitHub commits or pull requests.

Each due sync diffs the normalized source against the stored active catalogue and publishes only
the changed rows, plus explicit deactivations for rows the source no longer publishes. A day's
upstream edits are a handful of models out of ~8,300 (a single-day record from 2026-10-13: 8 price
changes, 3 renames against an 8,319-row catalogue — kept here as history, with no per-run artifact
in the repo, so the equivalent today is the sync result's own `changed`/`removalCount` counts rather
than a re-runnable probe), so an unchanged or barely changed day writes one state
row instead of rewriting the whole table through staging, the catalogue and its indexes, and a
full-table `is_active` flip. A forced sync always publishes — and so bumps the generation for
cursor and ETag invalidation — even when the diff is empty. Rows whose content did not change
keep the `fetched_at` and generation they were written with; the active view is served by
`is_active`, not by the generation column.

The sync also reports zero-price flips. A source row that previously carried a positive price and
now reports 0/0 is applied like any other change — a legitimate free launch and an upstream
regression are indistinguishable in the diff — and is listed in the sync result's `zeroFlips` (and
logged by the scheduled handler) so the operator can verify the affected costs before trusting them.
A row that was already zero-priced is not reported again.

On first deployment, apply migrations `0030_model_pricing.sql` through
`0034_drop_api_rate_limits_reset_index.sql` in order before publishing the Worker. Migration 0030
creates the generation state column together with the sync state table; migration 0031 contains only
idempotent staging-table and index creation; migration 0032 repairs legacy ownership of the reserved
public slug; migration 0033 adds the expression index used by rate-limit cleanup; and migration 0034
removes the superseded reset-time index. All five migrations are safe to retry. Subsequent price
changes are written directly by the Worker Cron and do not require a repository checkout or review
loop.

Current prices are available at the deployment's `/api/public/model-pricing` endpoint. The
`model-pricing` slug is reserved and cannot be saved through profile settings. The included
`0032_reserved_model_pricing_slug.sql` migration renames any legacy owner to
`model-pricing-legacy`, or to the first available deterministic
`model-pricing-legacy-<user-id-suffix><sequence>` slug when that target is occupied; rerunning the
migration is idempotent. If the bounded numeric suffix space is exhausted, it first tries a
fixed-width hexadecimal fallback and then continues through deterministic candidates until a free
slug is found. The fixed catalogue route also
takes precedence over the reserved endpoint.
The catalogue remains available through `/api/v1/model-pricing` as a compatibility alias. The default
response contains 100 active models; use `limit` and the returned cursor to page through the
catalogue without requesting the full directory at once:

```text
GET /api/public/model-pricing
GET /api/public/model-pricing?provider=openai
GET /api/public/model-pricing?includeInactive=1
GET /api/public/model-pricing?includeInactive=1&cursor=<nextCursor>
GET /api/public/model-pricing?includeInactive=1&limit=1000
```

Use `provider=<models.dev provider id>` to narrow the response. Provider IDs must use the
validated provider-id format; model IDs are stored exactly as published by the source and may
contain characters such as `/` or `:`.
The response contains `models` and `nextCursor`; when `nextCursor` is non-null, pass it unchanged
as `cursor` to read the next page. `limit` is optional (default 100) and accepts an integer from
1 to 1,000; pages contain at most that many rows, so Worker and D1 reads remain bounded. Follow
`nextCursor` for larger catalogues; inactive history is never silently truncated. The response also
carries a generation-bound `ETag` and a short public cache policy;
send `If-None-Match` to receive `304` when the active catalogue generation and page are unchanged.
A Cache Rule on the deployed zone rewrites a short positive `max-age` under `/api/public/*`
to the four-hour Browser Cache TTL, so the public route cannot express its policy as a
`max-age` of 60 — it reached clients as `max-age=14400`. The public route therefore answers
`public, max-age=0, must-revalidate`, whose header value the zone passes through untouched, and
relies on the ETag to turn each revalidation into a `304`. **Passing the header through is not the
same as honoring it as a freshness guarantee:** the same path is served from the edge cache. Probe
it with (repeat a handful of times; use `curl` or another non-default User-Agent — see "Checking
whether a sync has recovered" below, since Cloudflare's bot rules answer the stock `Python-urllib`
UA with 403, which reads like an outage):

```bash
for run in 1 2 3 4 5; do
  curl -s -o /dev/null -D - https://tokenboard.chaosyn.com/api/public/model-pricing \
    | grep -iE '^(cf-cache-status|age|cache-control):'
  sleep 20
done
```

Probes on 2026-12-29 and 2026-12-30 recorded `cf-cache-status: HIT` on this path with
`cache-control` still `public, max-age=0, must-revalidate`, and `age` values spanning **0, 21, 42
and above 170 seconds** across runs minutes apart; one probe returned no `cf-cache-status` header
at all. **`age` is not a bound the zone enforces.** It counts up only while one edge entry stays
unreplaced, so its value depends on when the origin last refilled that entry — an `age` of 0 means
the entry was filled moments ago, **not** that the path is uncached. Read the spread as the
observation, not as a contradiction: the two durable findings are that HITs occur at all and that
the header is not rewritten. So public-catalogue freshness is decided by the zone's own cache
configuration, at minutes-to-hours granularity, not by this directive; `must-revalidate` here
bounds what a revalidating client does when it reaches the origin, it does not promise that nothing
ever serves a stale copy. Do not "fix" this by switching to `no-store`: that removes the edge's
ability to absorb reads and pushes every request back to the origin, which also increases pressure
on the IP ceiling below. **Scope of these probes:** they cover the public Worker
`tokenboard.chaosyn.com` only. The private zone was not probed in the 2026-12-30 round, so its
edge behavior is unmeasured here and should not be assumed to match — re-run the loop above
against it (and against `/api/v1/model-pricing`, which the rule does not match) before restating
any figure for that deployment.
Its Worker cache entry is written
separately under `public, max-age=300` so an edge hit does not reach D1; `server.ts` splits the
two the same way for the usage cards. A request answered from that Worker cache entry returns
before the endpoint's 120/60s IP ceiling runs, so a cache hit is not charged against it; every
miss — including a novel `cursor`, which cannot match an entry — is charged, counted by a
Workers Rate Limiting binding (`RATE_LIMIT_120`): the count is per Cloudflare location and
approximate, which is what the ceiling is for — bounding the D1 reads one location can be
driven to make. A refused request is HTTP 429 with `Retry-After: 60` (the binding reports no
reset instant, so the whole window is advertised, matching the collector's bare-429
assumption). Deployments without the binding keep the exact `api_rate_limits` D1 counter, and
so do every 15-minute-window policy and the write-side ceilings (per-upload-token ingest and
ingest check, the per-user notifications form) — those are abuse guards whose exact, global
counts matter more than the D1 round trips they cost. The collector is unaffected either way:
it reads `/api/v1/model-pricing`, which is not matched by the rule and keeps `max-age=60`.
The "every miss is charged" premise above, and the note that a novel `cursor` always misses, hold
only against the *Worker's* own cache key, which is built from `provider`, `includeInactive`,
`limit` and `cursor`. The **zone's** Cache Key is configured outside this repository and carries
no record here. What was observed (public Worker, 2026-12-29 probe record, and not re-run by the
2026-12-30 round — treat it as the weaker of the two cache claims above) is that a non-whitelisted
query parameter is folded into one edge entry rather than producing a distinct miss: repeat
`curl -s -o /dev/null -D - "https://tokenboard.chaosyn.com/api/public/model-pricing?nonce=$RANDOM"`
and watch for `cf-cache-status: HIT` on a parameter the Worker's own key ignores. Whether the edge
separates entries the way the Worker's key does for the four documented parameters is **not recorded
in this repository** — a probe that adds `?provider=openai` may return no `cf-cache-status` header at
all, which does not distinguish MISS from BYPASS or DYNAMIC, so no claim about edge keying for those
four is made here. On the reading above, a request that varies only a non-whitelisted
parameter does not add to the D1-read or rate-limit count this ceiling is sized for, whatever the
Worker's own key does. Anyone who changes that zone-side whitelist has to re-check this
paragraph's premise against it, since nothing in the repo currently pins it.
An invalid, expired, or filter-mismatched cursor or limit returns HTTP 400 with an explicit API
error; discard that cursor and restart from the first page. Keep the same `provider`,
`includeInactive`, and active generation (implicitly carried by the cursor) when following a
cursor.

For an immediate refresh, configure a Worker secret once and call the protected endpoint:

```bash
# `wrangler.production.jsonc` is the operator's local target config and is gitignored, so on a
# fresh clone this path does not exist — copy `wrangler.production.example.jsonc` into place first.
pnpm exec wrangler secret put TOKENBOARD_MODEL_PRICING_SYNC_TOKEN --config wrangler.production.jsonc
curl -X POST \
  -H "Authorization: Bearer <the-secret>" \
  https://<tokenboard-domain>/api/v1/model-pricing/sync
```

The secret is not stored in Wrangler vars or committed files. The endpoint accepts a `Bearer`
scheme followed by one non-whitespace token. The endpoint first performs a read-only availability
check for the invalid-credential shield, then verifies the token. Invalid credentials consume a
separate 30-request-per-15-minute client-IP shield, while valid requests are limited to five requests
per 15 minutes for the configured sync token. The valid limit is intentionally global for callers
sharing that one Worker secret, so rotating source IPs
cannot bypass the burst guard. This keeps invalid traffic from consuming the legitimate operator's
refresh budget while still slowing credential guessing. The invalid shield trusts Cloudflare's
`cf-connecting-ip`; requests through a non-Cloudflare proxy without that header share a fail-safe
`unknown` bucket. The limit is a burst guard for the forced refresh path and does not replace the D1
ownership lock. A rate-limited response is HTTP 429 and includes `Retry-After` in seconds.

A manual request forces a refresh, but still uses the same due-check override, lock and atomic
publish path as the scheduled job (forced, so it republishes and bumps the generation even when
the fetched catalogue is identical). Forcing also steps over the relative growth allowance while
leaving the absolute entry ceiling in place; see "Sync size guards" below for what each gate covers. The protected manual response reports sync status, model
count, and a redacted sync state (it never returns the lock token); the public catalogue only
returns model rows and the pagination cursor. A failed fetch or activation keeps the last
successful generation and records the failure for the next scheduled retry.

### Sync size guards

Three ceilings and one floor bound what one sync may publish. Each exists for a different reason,
so raising the wrong one "fixes" a failure while breaking something downstream.

1. **Entry-count gate — 20,000** (`maxModelPricingEntries`, `source.ts`). Counted in the entries the
   guard actually accepts: rows with numeric input *and* output prices, which is 10,431 of the 10,883
   entries upstream (522 of them at 0/0) as measured 2026-12-29. Re-measured the same way on
   2026-12-30: 10,436 of 10,888, 520 at 0/0. Reproduce with:

   ```bash
   curl -s --max-time 60 https://models.dev/api.json -o /tmp/models-dev.json
   node -e 'const r=JSON.parse(require("fs").readFileSync("/tmp/models-dev.json","utf8"));
   const ok=(v)=>typeof v==="number"&&Number.isFinite(v)&&v>=0;
   let total=0,acc=0,zero=0;
   for(const p of Object.values(r)) for(const m of Object.values(p?.models??{})){total++;
     if(ok(m?.cost?.input)&&ok(m?.cost?.output)){acc++;if(m.cost.input===0&&m.cost.output===0)zero++;}}
   console.log({total,accepted:acc,zeroPrice:zero});'
   wc -c < /tmp/models-dev.json
   ```

   It is a collector-compatibility and
   diagnosability gate, not a memory gate.
   The placement arithmetic has to use the byte gate's own denominator: the 16 MiB limit is charged
   against the *whole payload* — provider metadata, JSON syntax, and the 452 entries the guard never
   accepted — while this counter only sees accepted entries. Density therefore has to be divided
   **within one reading**, never across two: 2026-12-29 gives 7,524,100 bytes over 10,431 accepted
   entries = **721.3 bytes per accepted entry**, so 16 MiB carries about **23,259** entries (23,258 on
   the 7,524,113-byte second reading), and 2026-12-30 gives 7,530,821 bytes over 10,436 accepted
   entries = **721.6**, about **23,249**. The two readings agree to 0.04% on density (721.32 vs 721.62)
   and to about 10 entries on capacity (23,259.0 vs 23,249.4), which is the reason both are kept: no
   single capacity number here is "today's",
   and re-running the command above is how the current one gets quoted. A ceiling of
   20,000 therefore answers before the byte gate for as long as the average stays at or below
   `16 MiB / 20,000` — about **839 bytes per accepted entry** (exactly 838.86, so at a flat 839 the
   byte gate would answer first, around 19,997 entries) — 16% above either density (16.3% over 721.3,
   16.25% over 721.6). Answering first is
   what makes the refusal actionable: this gate names the returned count, the baseline, its date and
   the allowance, where the byte gate can only say
   `Model pricing source response exceeds 16777216 bytes` — the text is built in `readBoundedBody`
   (`source.ts`) from `maxModelPricingSourceBytes`, so it quotes a byte count and never an entry
   count, and it never renders the "16 MiB" spelling. To find it in the Worker log, grep the stable
   prefix `Model pricing source response exceeds`.
   **The guarantee is conditional.** Once the average passes about 839 bytes per accepted entry (larger
   price objects, more metadata per model — against the two dated readings above it sits at 721.3 and
   721.6, so the margin today is about 16%), the byte gate answers first again and the operator loses
   the numbered explanation; the response is then the same as for raising the byte ceiling — re-derive
   both gates together.
   Two harder limits stay far above it, and that is the sense in which this gate answers first: the Go
   collector paginates the public endpoint 1,000 rows at a time and stops at 100 pages, so a catalogue
   past **100,000** makes `FetchCatalogue` fail with
   `Model pricing response exceeded the pagination limit`
   (`clients/go/internal/pricing/catalogue.go`) — the diff walk gives up past **200,000** active rows
   (`catalogueDiffMaxRows`, `repository.ts`). Reaching 100,000 does **not** block the upload path:
   `FetchCatalogue`'s caller `LoadCatalogue` (`catalogue.go:168`) treats that failure like any other
   refresh failure — it records a backoff marker, falls back to the last successful cached catalogue
   or the bundled static pricing, and returns no error to the caller (`catalogue.go:236-260`). What
   degrades is price accuracy, silently except for a stderr
   diagnostic, and the backoff means the next refresh does not retry immediately. It is still worth
   staying well clear of: a catalogue that big would leave every collector pricing from a stale
   snapshot indefinitely, not just this sync.
   Recording the missteps, because they are easy to repeat: 80,000 was unreachable (no real density
   fits it under 16 MiB). It was replaced by 24,000, which was *also* unreachable — that derivation
   used the median size of a single model's own JSON (654 B) as if it were the payload cost per
   accepted entry, ignoring everything else in the document, and 24,000 exceeded the byte gate's own
   capacity on either dated reading above (23,249 to 23,259). 20,000 is the first value derived from
   bytes-per-accepted-entry.
2. **Growth allowance** (`allowedModelPricingEntries`, `source.ts`). When the sync state carries an
   accepted baseline, the limit is `min(20,000, baseline + max(5,000, 200 per day of outage))`. Both
   terms are multiples of the same churn readings, and they are stated as multiples so nobody has to
   re-derive them: the 5,000 floor is about **158x** the ~32/day long-window rate and **78-91x** the
   ~55-64/day December band, while the 200/day term is **6.3x** the ~32/day rate and **3.1-3.6x** the
   December band. So the floor covers an ordinary day's churn many times over. The dated endpoints are
   the "The source was manually checked on 2026-08-17" note near the end of this file (it records
   6,617 raw model records reduced to 6,198 accepted under the Worker's own validation, so the two
   counts are on the same basis as item 1) plus item 1's own 2026-12-29 result. They give: 2026-08-17
   (6,198 accepted) to 2026-12-29 (10,431) is 4,233 entries over 134 days, i.e.
   **~32 per day** — an earlier revision of this paragraph wrote ~22 there, which does not follow from
   its own endpoints — while the single day-pair measured here (10,431 on 2026-12-29, 10,436 on
   2026-12-30) moved by only 5. The ~55-64/day band quoted for 2026-12 comes off deployment history
   during that month and no per-day artifact is kept in the repo, so treat the rate as a lumpy window,
   not a constant, and re-derive it from item 1's command on two dates before changing
   `modelPricingGrowthEntriesPerDay`. The per-day term is what stops the gate latching: a
   refusal leaves `model_count` where it was, so a fixed allowance would re-compare the same catalogue
   against the same stale baseline and refuse it forever. **This recovery is conditional on the clamp:**
   once the baseline reaches `20,000 - 5,000 = 15,000`, the day-aware widening is flattened by the
   absolute ceiling and the gate becomes a flat wall that can refuse forever.
   Do not read the byte gate as a reason that is unreachable: 15,000 is below the 23,249 to 23,259
   accepted entries 16 MiB carries on either dated reading above, so the byte gate never blocks growth
   from reaching 15,000. What actually
   happens is that growth past **this** ceiling transfers the refusal to the byte gate — the outage
   does not disappear, it reappears as an opaque size error instead of a numbered one. The conclusion
   is therefore procedural, not physical: anyone who raises `maxModelPricingSourceBytes` (or sees the
   average density pass 839 bytes) must re-derive `maxModelPricingEntries`, the floor and the per-day
   term in the same change, or the self-latching shape returns through that door.
3. **Shrink floor** (`minimumModelPricingEntries`, `source.ts`). The mirror of item 2, and the reason
   the growth allowance's own recovery argument only holds: the entry-count gate and the growth
   allowance above are both **upper** bounds, so a payload that comes back structurally truncated —
   not byte-truncated, which dies in `JSON.parse` — is smaller than every number checked so far and
   sails through. That is not hypothetical: upstream has reshaped its payload before (migrations
   0025/0038), and a smaller-but-valid catalogue is exactly what a partial upstream regression looks
   like from here. Accepting it would rewrite `model_count` down to the collapsed size, and recovery
   would then be bounded by the *same* day-aware allowance in item 2, climbing back at roughly 200
   entries per day — a collapse from 10,431 to 500 takes about 50 days to pass the growth gate again
   (49 days: allowance still short; 50 days: just clears).
   The scheduled path refuses a catalogue below
   `max(0, min(modelPricingShrinkFloorEntries, baseline - allowance))`, reusing the same
   `modelPricingGrowthFloorEntries` / `modelPricingGrowthEntriesPerDay`
   constants as item 2 rather than inventing new ones: a real day's churn (item 2's dated endpoints
   reproduce as ~32 entries/day and its December band is ~55-64/day off deployment history — both are
   *upward* counts; equal downward churn is an inference from that same order of magnitude, not a
   measured deprecation series — re-derive both directions from item 1's
   command on two dates before moving this constant) has to stay clear of the guard in
   both directions, and only the lower of the two terms binds depending on how large the baseline is
   relative to the allowance — and for a floor, "lower" means "wider": at the healthy size counted
   with item 1's command on 2026-12-30 (10,436 accepted entries) the 5,000 constant is the lower
   term, so that is the line, not
   `10,436 - 5,000 = 5,436`. Deliberately `min`, not `max`: taking the higher term would raise the
   refusal line for exactly the large-catalogue case and make a legitimate mass deprecation harder to
   publish, while adding nothing against the collapse class. `force` steps over this floor, exactly as
   it steps over the relative
   growth allowance — both are guesses about ordinary churn, not compatibility limits — and a refusal
   on this branch always reports `gate=shrink; forced=no`, since a forced run cannot reach it.
   **What this gate removes is the worst case, not the class.** It refuses below 5,000 entries at a
   healthy baseline, so it does stop the "500 out of 10,431, 50 days to climb back" shape above — but
   the collapse it lets through is 5,000 entries, about a 52% removal, and recovery from *that* floor
   is still bounded by item 2's day-aware allowance (`5,000 + 200 × d` must reach the target): from a
   5,000-entry baseline, the size item 1 measured on 2026-12-30 (10,436 accepted entries) takes
   **28 days** to pass the growth gate again, and 11,000 takes **30 days**.
   So this gate turns a multi-month outage into a multi-week one for the worst
   accepted collapse; it does not close the class, and a refused sync is still the operator-facing
   signal, not a resolved problem.
4. **Response-byte gate — 16 MiB** (`maxModelPricingSourceBytes`). The payload is read whole into a
   string before `JSON.parse`, so this is the ceiling that actually bounds memory. It shares the
   fetch with a 20-second `AbortSignal.timeout` (`source.ts`) that covers the entire body stream, so
   16 MiB already needs a sustained ~840 KB/s from the origin; raising the byte ceiling without
   touching the timeout means the first failure is an opaque timeout rather than a size refusal.

History of the count gate: a flat 10,000 was in place from the feature's introduction until
`serverVersion` 0.7.0. Two deployments are involved and their numbers are **not interchangeable** —
they were last fed at different moments and disagree by a few hundred rows.

**Operator's private deployment.** Read from D1 `tokenboard-independent` — the `database_name` bound as
`DB` in the operator's local target config `apps/web/wrangler.production.jsonc`, which is gitignored
and so not in the repo (its role in `deploy.mjs`'s resolution order is in `AGENTS.md`), measured
2026-12-29:

- `model_pricing_sync_state`: `status = 'failed'`, `last_success_at = 2026-12-19T23:30:54.674Z`,
  `model_count = 9,904`, `last_error` ending in `refusing more than 10000`.
- `model_pricing` where `is_active = 1`: **9,904 rows**, newest `fetched_at = 2026-12-19T23:30:42.328Z`.
- Frozen **9.0 days** as of 2026-12-29T00:00Z.
- Against the upstream: **652** accepted keys absent from what it serves, **233** accepted model names
  that carry no price under any served provider. The first successful sync after this change is
  expected to write roughly 955 rows (the 652 missing keys plus the rows whose content moved).

**Public Worker `tokenboard.chaosyn.com`.** Counted by paging its public endpoint, measured 2026-12-29:

- **9,909 served rows**, newest `fetchedAt = 2026-12-20T06:00:02.010Z`.
- Frozen **8.7 days** as of 2026-12-29T00:00Z.
- Against the upstream: **647** missing keys, **231** names with no price anywhere; roughly 943 rows
  expected on the next successful sync.
- The upstream account's D1 is not readable from the operator account, so this side is the one anyone
  can verify; the private side is verifiable only by whoever holds that Cloudflare account.

Read the private state row with (note `--remote`: without it wrangler queries the local Miniflare
snapshot, where this table does not exist, and the query fails with
`no such table: model_pricing_sync_state` — which reads exactly like "this deployment never synced"):

```bash
cd apps/web && npx wrangler --config wrangler.production.jsonc \
  d1 execute tokenboard-independent --remote \
  --command "SELECT status, last_success_at, model_count, substr(last_error,1,72) FROM model_pricing_sync_state"
```

The crossing date itself is not recoverable from either side: only the last success and the current
upstream size are. Both deployments last succeeded on 2026-12-19/20, and the upstream reached 10,431
accepted entries by 2026-12-29, so every sync in between was refused.

### Checking whether a sync has recovered

Page the deployment's public catalogue until the response stops carrying `nextCursor`, then diff the
served `(provider, modelId)` key set against the upstream's **accepted** key set — the entries of
`https://models.dev/api.json` whose `model.cost.input` and `model.cost.output` are both non-negative
numbers. Report two counts:

- **missing keys**: accepted upstream keys that the deployment does not serve. This is a gross count,
  not a subtraction of totals — the served side also carries keys the upstream no longer publishes,
  so `accepted − served` (10,431 − 9,909 = 522 on the public Worker) is *not* the same number and
  should not be quoted as one. Measured 2026-12-29: **647 keys** public, **652** private.
- **names with no price anywhere**: accepted upstream model ids that appear under no served provider.
  These are the models a collector cannot price at all. Measured 2026-12-29: **231** public, **233**
  private.

Both should fall toward zero on the first successful sync after this change.

The upstream half of that diff is reproducible with the command in "Sync size guards" item 1. The
served half is the `(provider, modelId)` set collected by paging this endpoint with `limit=1000`
following `nextCursor` to exhaustion (the loop itself is not written out here because checking a
transcription of it means probing a live deployment, which is not something this document's
maintenance pass does). The counts quoted above are therefore the 2026-12-29 record read through that
method, not a re-runnable artifact stored in the repo.

Use `curl` (or any client that sends a non-default User-Agent) rather than Python's `urllib` defaults:
Cloudflare's managed bot rules answer the stock `Python-urllib/X.Y` UA with **403**, which looks like
an outage from the client side while the endpoint is healthy — the same request with `curl` returns
200. Verified on 2026-12-29 against both deployments.

Before raising 16 MiB:

- Measure this fetch+parse path's peak RSS locally. Local `wrangler dev` and miniflare run the same
  workerd engine as production (this repository treats `wrangler d1 execute --local` as "the same
  engine and the same limits as production"), so the number is meaningful; what local does not
  reproduce is the enforced 128 MB isolate accounting a real deployment runs under, so read a local
  figure as a floor, not a verdict.
- Re-read Cloudflare's published limits at the time of the change rather than trusting anything
  written here. As fetched from the Workers limits page on 2026-12-29: CPU time per Cron Trigger is
  10 ms on the free plan and 5 minutes (default 30 seconds) on the paid plan, with a separate
  15-minute CPU budget for cron intervals of one hour or more. Treat those as a snapshot of that
  page's then-current version.
- Re-derive the entry ceiling, the floor and the per-day term together, per point 2 above.

One more cost worth naming: a refused sync retries hourly (`modelPricingFailureRetryDelayMs`,
`repository.ts`), so a ten-day freeze is roughly 240 full upstream fetches and parses — about 7.5 MB
each. That is the real price of a gate that is wrong, and it is why refusals carry numbers.

### Noticing that the sync stopped

A failed sync used to leave only a `console.error` on the cron path and a `status` column nothing
read. `GET /api/v1/health` now answers a `modelPricing` block —
`{ enabled, status, lastSuccessAt, modelCount, hoursSinceSuccess }` — with the same fail-soft shape as
the schema probe: a database it cannot read yields `status: "unknown"` and a 200, never a 500. That
read is one indexed single-row lookup per health request, inside the same `health-read` ceiling as the
schema probe.

This is a pollable surface, not a page. Nothing in this repository alerts on a failed sync — the
catalogue-collapse and zero-flip notices are `console.error` only, and the webhook channel delivers
daily reports, not sync failures — so the ten-day outage is not "solved" by this field; it becomes
detectable the first time something asks.

The alert criterion is `enabled && (hoursSinceSuccess === null || hoursSinceSuccess > 48)`. Each part
has to be able to fire, or the rule is worse than having none:

- `enabled` keeps a deployment that runs no sync on purpose from paging. It comes from
  `TOKENBOARD_MODEL_PRICING_SYNC_ENABLED`; a malformed value throws rather than reading as off.
- `hoursSinceSuccess === null` covers never-ran, cannot-tell, and unusable-clock rows. Testing the
  threshold alone would switch the alert off for exactly those, since `null > 48` is false. A future
  dated `last_success_at` (clock skew) is reported as `null` for the same reason: a negative age
  never exceeds a threshold, and clamping it to zero would read a broken clock as "synced moments
  ago".
- 48 hours is twice the default 24-hour interval. A deployment that configures a longer interval
  (`TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS`, up to 168) must raise the threshold above its own
  interval, or it pages on a healthy catalogue.

The stored failure text is deliberately not exposed: the endpoint is anonymous and that text carries
the upstream URL and a response excerpt. The consequence is that a refused catalogue and an upstream
outage are indistinguishable here — both are `status: "failed"` over an old `lastSuccessAt`. To tell
them apart, read `model_pricing_sync_state.last_error` or the Worker log. A refusal names the returned
count, the accepted baseline and its date, and the bound it exceeded, and carries two machine-readable
discriminators: `gate=relative|absolute|shrink` for which guard actually refused this sync, and
`forced=yes|no` for whether the run had already stepped over the growth allowance or shrink floor.
`gate` is classified by the effective bound, not by whether a baseline row exists: an allowance clamped to the
ceiling (a baseline at or above 15,000 entries) and the `model_count = 0` bootstrap row that
`claimModelPricingSync` inserts before the first success are both refusals by the absolute ceiling —
`force` steps over neither. For the clamped case the refusal says so in its detail and the lever is
the ceiling itself, not the growth floor or per-day term; a zero count is reported as no accepted
baseline, matching the absolute-ceiling fallback that `allowedModelPricingEntries` applies to a
`model_count` of zero, and matching the shrink floor's own rule that no usable baseline never refuses
a shrink (`minimumModelPricingEntries` returns 0 for a non-positive baseline, so the branch is
unreachable there). `gate=shrink` is the third value and the only one that reports `forced=no` by
construction — `force` steps over the shrink floor, so a forced run cannot reach that branch, which
is what keeps the three `gate` values and the two `forced` values from ever colliding. The five
refusal branches
(relative, clamped-to-ceiling, forced absolute, no-baseline absolute, shrink) each have a
payload-level test asserting its own markers — prose alone is not assertable, since the earlier
wording "this is not a forced sync" contains the word `forced` and so passed on both branches.

A forced sync (`POST /api/v1/model-pricing/sync`) steps over the *relative* allowance and the *shrink*
floor but never over the absolute ceiling: forcing is the operator's lever against a heuristic that is
simply wrong, and it must not become a lever against collector compatibility. Without it the only way
out of a wrong allowance was to ship a new constant, which is the shape of the outage being fixed here.

## Collector integration

The Go client since 2026-11-10 (S5) prices every source in its own process from a frozen copy of
the `ccusage@20.0.33` rate tables (`internal/nativepricing`); it no longer downloads or runs
`ccusage` (the TypeScript collector, which did call it, was deleted in v0.7.0). Before a normal
preview or sync the client derives the origin from
`TOKENBOARD_ENDPOINT`, reads the paginated `/api/v1/model-pricing` compatibility alias, and writes a
merged temporary `ccusage`-shaped config under `TOKENBOARD_STATE_DIR`. Dynamic catalogue prices
override the bundled pricing baseline (the Go client embeds `clients/go/internal/pricing/ccusage.json`, the only shipped copy since the collector's v0.7.0 deletion; the old byte-identity CI gate went with it); a user-supplied `TOKENBOARD_CCUSAGE_CONFIG`
remains the highest priority layer. The generated config is passed through
`TOKENBOARD_DYNAMIC_CCUSAGE_CONFIG`. The file keeps ccusage's shape because the Go adapters parse the same `pricingOverrides`
shape and the maintainer-side golden generators mint their fixtures with it as `--config`
block.

In-process pricers resolve a source's report through the same config layers ccusage applies
(`ResolveScope`): root `defaults`, `commands["<agent> <report>"]`, `commands["<report>"]`,
`commands["<agent>:<report>"]`, `<agent>.defaults` and `<agent>.commands["<report>"]`, later layers
winning. That is how a user pins a price for one source. DeepSeek Harness (agent `dsh`, report
`daily` — a TokenBoard-only scope, ccusage has no DSH command) is priced per event from the shipped
tables, which already carry the DeepSeek rates (`internal/nativepricing/pricing_at.go` pins the
`deepseek-v4-pro` / `deepseek-v4-flash` peak/off-peak schedule at each event's timestamp); what it
ships is no DSH-specific fixed price, so a user who wants their own number puts it in
`commands["dsh daily"].pricingOverrides` (the root `defaults` layer also reaches it) of
`TOKENBOARD_CCUSAGE_CONFIG`. DSH is the seventh non-test `LoadEmbeddedCorpus()` call site
(`internal/collect/providers/codex/native.go`,
`internal/collect/providers/ccusagetool/native.go`, `internal/cli/cli.go`,
`internal/collect/providers/claudecode/routing.go`, `internal/collect/adapters/claude/cost.go`,
`internal/collect/adapters/codex/aggregate.go`, and now
`internal/collect/providers/deepseekharness/deepseekharness.go`), so the catalogue row-selection rule
and the exact-only stamping below apply to DSH lookups the same way they apply to every
other in-process pricer.

Cost scope note (2026-11-10): the frozen tables match `ccusage --offline` bit for bit, while an
online ccusage run may price from LiteLLM's live table instead. Over a one-week window on the
maintainer's machine that difference was -7.7% on total cost, concentrated in the deepseek family;
it is a rate-source boundary, not a missing model (`docs/research/2026-11-10-s5-flip-coverage.md`).
New claude/codex/tool usage is priced from the frozen tables. The server never recomputes a
historical `costUsd` on its own; a client that re-uploads the same `(source, date, model)` with a
different cost does overwrite it, because `snapshot_hash` covers `costUsd` and the upsert writes
the incoming row (see `docs/research/2026-11-13-s5-migration-diff-ledger.md`).
For Codex request-level repricing, models explicitly listed in the user's `pricingOverrides` are
excluded from catalogue and static context rules so the explicit prices remain authoritative.

### Catalogue row selection

The catalogue is provider-scoped while usage records carry only a model id. Since 2026-12-19 every
model id in the catalogue is priced from one of its provider rows, picked the way upstream ccusage
compacts its models.dev snapshot (`nix/tools/models-dev-gen/compact.ts`). The ranking reads
the rules artifact upstream ships — `internal/nativepricing/data/models-dev-catalog-rules.json`,
with the `owners` and `platforms` provider lists and the authored model ids — and mirrors upstream's
comparator:

1. A row whose input and output are both zero never represents a group that has a priced row, so a
   $0 placeholder (a token-plan or coding-plan row) cannot silently price a model as free. A group
   whose rows are all zero is free: it keeps a $0 key of its own so no other key can answer for it.
2. Among priced rows the winner is the highest-trust provider — an authoring owner over a platform
   (`amazon-bedrock`, `azure`, `azure-cognitive-services`, `google-vertex`,
   `google-vertex-anthropic`) over any reseller — then the row with a long-context tier, an explicit
   cache-read price, an explicit cache-write price and a context limit, then the alphabetically
   first provider and the smallest model id.

The pick does not depend on the row order the public catalogue returns (`ORDER BY provider,
model_id`) — a server-side ORDER BY change must not move what every collector bills — and the
Codex request-level context rules are built from the same selection
(`pricing.SelectCanonicalDynamicPricingModels`), so the override layer and the context rules bill
one model from one row. CI's golden pins both.

The comparator is byte-identical in ccusage 20.0.33 and 20.1.3, so the upstream version does not
change it. The rules artifact does change with the version, and the collector ships the one that
belongs to the release its corpus is pinned to: ccusage 20.0.33
(`rust/crates/ccusage-core/src/models-dev-catalog-rules.json`, sha256 `467e09d8…`, 70 owners and 552
authored ids), because the corpus, the rules and the frozen rate tables are one pinned upstream
release, and 20.1.3 moved the artifact to a different crate
(`ccusage-pricing-snapshots`), so taking the newer artifact alone would mix two releases in one
snapshot. The fast and flex multipliers are not in that artifact — they live in two separate
pinned assets (`data/fast-multipliers.json`, `data/flex-multipliers.json`) — so swapping the rules
alone would change no multiplier. Measured against the 2026-12-19 catalogue, the 20.1.3 artifact (99 owners,
700 authored ids) changes no override price and adds 44 exact-only stamps; with the escape
described below in place, those 44 change 15 of 15,929 measured suffix spellings
(`docs/research/2026-11-13-s5-migration-diff-ledger.md` §5.5).

Before this rule the collector kept an id only when its positive-priced rows agreed exactly on
price and otherwise dropped it, patching around the drop by anchoring the official vendor's row
under the base id. The drop was the bug: `ccusage` matches an override key to a session model by
price-key containment, not exactly, so an id with no key of its own was answered by a longer
catalogue key that merely contained it. On the 2026-12-19 catalogue (9,795 rows, 4,038 published
spellings of 3,685 ids) that is how `deepseek-v4.1-flash` was billed at a reseller's
`deepseek/deepseek-v4.1-flash-1214-uncensored` rate ($0.12/$0.45, where `liquid`'s row says
$0.0868/$0.21), how `group/auto-dfmodel` picked up the `auto` key, and how
`xiaomi/mimo-v2.6-flash` was billed at its sibling's `-uncensored` rate ($0.5/$1.5) instead of its
own $0.16/$0.32. Every catalogue id now has a key, so no foreign key can answer for it, and the
anchor is gone with the drop it worked around.

### Exact-only keys

`ccusage`'s override channel has no exact-only flag: `apply_override` always inserts into the
primary table, where every key is a fuzzy candidate. The catalogue layer stamps the keys upstream
marks exact-only on its models.dev rows — an id that is a tier variant of an authored model
(`<authored>-...`, such as `glm-5.3-flash` or `glm-4.7-flash-free`) or carries no digit at all,
such as `auto` or `deepseek-flash` —
and carries the stamped set beside the override map
(`pricing.PreparedConfig.CatalogueExactOnlyModelIDs` →
`nativepricing.Corpus.WithCatalogueOverrides` → `CorpusModel.ExactOnlyOverride`). A stamped key
answers a lookup that names it — its published spelling, or a `.`/`@`/`-` respelling of it, the
same way the embedded models.dev snapshot's own `exactOnly` rows answer a respelling — and is
skipped by the fuzzy scan, so a router tier or fine-tune variant that merely contains the name is
no longer billed from it. Several published spellings of one id do not make a respelling
ambiguous: the catalogue id is the normalized spelling, so those keys are one id with one price,
and the answer is the lexicographically smallest key, which is `ccusage`'s own tie-break for
equal-length candidates. The gate is on the candidate side: it keeps a stamped key from
answering other names, it does not stop other keys from answering a name that contains it.

The gate is not a blanket refusal, though. Upstream v20.1.3 lets an exact-only key answer a name it
still names — one that adds only a price-neutral suffix, because such a suffix names the same
listing at the same rates: a release date (`-20260101`, `-2026-04-23`), a reasoning-effort level
(`-minimal`, `-low`, `-medium`, `-high`, `-xhigh`, `-extra-low`, `-extra-high`), a snapshot word
(`-latest`, `-default`), OpenRouter's `-beta`, a `[1m]` block, a deployment revision (`-v2:1`), or a
family word such as claude's `thinking`. The collector ports that rule
(`internal/nativepricing/keys.go`, from ccusage's `pricing/keys.rs` and `pricing/data.rs`) with
upstream's vocabulary: `-thinking` names the same model for the claude, gemini, deepseek, glm, kimi
and mistral vendor families and for the 23 Qwen prefixes upstream lists (such as `qwen3.5-plus`,
`qwen3-vl-flash` or `qwen3.5-27b`), `reasoning`/`non-reasoning` for grok, and names a different model
for every other family (`qwen-plus-thinking` is not neutral: Alibaba bills some Qwen thinking output
separately). A suffix that is not
price-neutral — `-uncensored`, `-coder`, `-preview` — names another model, so the gate keeps it out
of the scan. On the 2026-12-19 catalogue the gate alone would change 13,799 of 15,929 measured
suffix spellings of the 937 classified keys; with the escape, 3,729 change: 3,726 of them are
spellings upstream v20.1.3 refuses as well (a suffix that is not price-neutral, a family word the
vocabulary does not cover, or a family name whose spelling differs in case), and 3 more
(`deepseek-flash-latest`, `deepseek/deepseek-flash-latest`, `qwen-max-latest`) are spellings
upstream's escape accepts as well — there the gate only stops another key from preempting the
stamped key. The escape also needs
the date rule to agree with it: ccusage 20.0.33 read only the eight-digit date, so `-2026-04-23`
after a key that ends in a digit was a version continuation and the escape's date branch could
never fire; the `YYYY-MM-DD` form is a release date here too, as in upstream v20.1.3.

Two deliberate deviations from upstream remain, both measured on the 2026-12-19 catalogue. Upstream
treats exact-only spellings that share one identity as ambiguous and answers them with nothing; the
collector answers with the lexicographically smallest of them, because the catalogue publishes
several spellings of one id and those are one id with one price — 69 such groups exist and all 69
carry a single rate, so the difference costs no price today. And matching stays case-sensitive
while the exact-only classification folds case: 49 of the 937 classified keys are spelled with
uppercase, and 64 of their lowercase spellings are unpriced, 13 of them because the gate now blocks
the fold that used to answer them (8 at the same rate as the key they name, 5 at another row's
rate). Upstream matches case-sensitively as well, so this is parity rather than drift.

On the 2026-12-19 catalogue 937 keys are classified exact-only and the corpus stamps 885 of
them. The 52 it does not stamp are keys the primary snapshot (LiteLLM + builtin) already prices:
a primary entry is never filtered as a fuzzy candidate in `ccusage` — filtering `gpt-5.6-luna`
would make it unreachable and change its rate — so overriding such a key keeps its dated
spellings (`gpt-5.2-codex-20260101`) fuzzy-reachable. The classification marks ids by name, so a
key the user's own `TOKENBOARD_CCUSAGE_CONFIG` spells is stamped as well; upstream's override
resolution reaches the same verdict. The bundled static layer keeps ccusage's primary-table
behaviour (`WithOverrides`), and the TypeScript mirror of the generator
(`scripts/lib/ccusage-pricing-overrides.mts`) emits the same set, pinned by the golden.

Matching is also case-sensitive: a session model `GLM-5.3-Flash` is not priced by a
`glm-5.3-flash` key. The catalogue publishes several spellings of one id (case and the `.`/`@`
separators differ), and selection emits only the winning row's spelling, so the collector repeats
each override under every spelling the catalogue publishes for that id. Aliases are only added for
ids that already have an emitted override, so no spelling the catalogue does not publish is
invented. On the 2026-10-27 catalogue this added 43 keys; over 2026-10-21..26 the Claude Code total
moved from 6903.42 to 6885.12 — some sessions previously fell back to `ccusage`'s own table (a
different price), others were unpriced at $0.

The catalogue cache is `TOKENBOARD_STATE_DIR/model-pricing-cache.json`, is written atomically, and
has a 24-hour TTL. A regular or manual sync refreshes an expired cache with ETag support. Hook mode
does not make network requests: it uses a fresh or stale last-successful cache, then the bundled
static config. A failed refresh never blocks token collection. Diagnostics identify the selected
source and refresh failure.

The Go client records a failed refresh in `TOKENBOARD_STATE_DIR/model-pricing-refresh.json` and skips
the next network attempt for ten minutes (`internal/pricing/RefreshFailureBackoff`): the cache file
only records successes, so without the marker one failing endpoint is re-fetched by the second
provider prepare in the same run (Claude Code and Codex are the only network-capable sources) and
again by every later run that day. A successful refresh clears the marker; a malformed marker, one
for another endpoint origin, or one outside the window is ignored and the attempt proceeds. The
marker is Go-only state. While the TypeScript collector existed, both clients shared the cache
file but only Go honoured the marker; the two therefore printed a different number of "refresh
failed" lines during an outage, and a recovery inside the ten-minute backoff kept Go on the
cached catalogue for up to one more window than the TypeScript side. The TypeScript collector
was deleted in v0.7.0, so only the Go behaviour remains. A model
with no TokenBoard override is not by itself a problem —
`ccusage` prices it from its own builtin catalogue — so the warning is emitted only for a model
that came back with real usage and zero cost, which is what an unpriced model actually looks like.

The generated `ccusage.dynamic.json` is a pure function of the catalogue, so a run whose catalogue
did not change produces byte-identical output. The writer compares before replacing and skips the
write when the bytes already match: the file is ~450 KB, every hook run would otherwise pay a
write plus a rename, and the mtime is otherwise useless as a "did the catalogue move" signal.

### Known limitation: `ccusage` folds variant keys onto base ids

`ccusage` resolves an override key against the observed model name by stripping trailing
`-`/`.`-separated segments, in both directions. Measured against 20.0.33: a session named
`base-model` is priced by any of `base-model-free`, `base-model:free`, `base-model-thinking`,
`base-model-preview`, `base-model-mini`, `base-model-20250101`, `provider/base-model` or
`base-model-x-y-z`, and a session named `base-model-extra` is priced by a plain `base` key.

The collector's lookup rule is ccusage 20.0.33's (`pricing.rs`): one id contains the other at a
price-key boundary, in both directions, with a release date allowed as the suffix (the eight-digit
form, and — as upstream 20.1.3 reads it — the `YYYY-MM-DD` form as well, for every candidate and
not only the gated ones). Upstream 20.1.3 rewrote that file into a `pricing/` module and tightened
the rule to a price-neutral suffix, so 20.1.3 does not fold `base-model-extra` onto `base` the way
20.0.33 does. The collector keeps the 20.0.33 fold for candidates that are not exact-only, and adds
20.1.3's escape for the ones that are, so the two halves upstream changed together are not
half-applied: the escape is what keeps a stamped key from losing the dated and effort-level
spellings it used to answer. Adopting the whole
20.1.3 resolver would move every folded spelling rather than only the stamped ones, and belongs
with the corpus bump that would carry the matching upstream release. The same rewrite also changed
which candidate wins when several match: 20.1.3 prefers a candidate whose last segment equals the
request's last segment, even when a longer key also matches (upstream's own case is a catalogue
holding `short/model-2.5` and `longer/catalog/model-2.5-extension` for the request `model-2.5`).
That rule is ported (`internal/nativepricing/find.go`, upstream's `fuzzy` helper in
`pricing/resolve.rs`): candidates whose last segment is longer than the request's drop out once a
candidate with the request's own last segment is in the running, and the longest key among the
survivors wins, with the lexicographically smallest key breaking a length tie. Measured against the
2026-12-19 catalogue the rule moves 27 of 52,384 measured names (every corpus and catalogue
spelling, each with ten price-neutral suffixes); for all 27 the port now lands on the row
upstream's own candidate rule and ranking pick for the same name over the same corpus.

The override layer cannot express "this exact `-free` variant is free while its base id is paid"
on the config side — the free key would also price the base. Two rules of the catalogue layer now
keep that fold from reaching a model the catalogue does price: every catalogue id has a key of its
own and an exact key beats a folding one, and the keys upstream marks exact-only (unversioned ids
and tier variants of an authored model, such as `glm-4.7-flash-free`) are skipped by the fuzzy
scan as candidates. On the 2026-12-19 catalogue `deepseek-v4-flash:free` is billed at $0 (its own
key) where it used to be billed at the base model's $0.15/$0.6, and `poolside/laguna-xs-2.1` at
its own $0 instead of a folding key's price.

Three gaps remain, reported here rather than papered over. A session model name the catalogue
does not publish at all (a local alias) can still be answered by any folding key that fits its
shape. A $0 key is only kept out of the fuzzy scan when its id is exact-only: 140 of the 255 $0
keys are not (they carry a version digit), so a longer name that contains one is billed $0 — the
direction is conservative, but `poolside/laguna-xs-2.1-coder` is priced at $0 by the
`poolside/laguna-xs-2.1` key. And matching is case-sensitive, so on the 2026-12-19 catalogue 85
names that are case or separator respellings the catalogue does not publish are unpriced —
`tee/glm-5-3-flash` (published as `TEE/glm-5.3-flash`), `minimaxai/minimax-m2-5` (published as
`MiniMaxAI/MiniMax-M2.5`) — where 29 of them used to be billed through a folding key that matched
only part of the name. A respelling that differs only in `.`/`@` vs `-` is
still answered by its own stamped key (`minimax-m2-5-free` from `minimax-m2.5-free`).

The catalogue is intentionally not joined into historical usage aggregation. An ingested `costUsd`
is the price that applied when the collector measured that day, not a live view of the catalogue, so
it survives later catalogue changes. A scheduled sync re-scans its lookback window on every run and
re-derives each day with the prices current at that moment; ingest therefore keeps the stored cost
whenever the re-derived token counts are identical, which is what a catalogue change alone looks
like. A day whose token counts actually moved is a new measurement and takes the new cost, so a day
that genuinely grew still reports the spend it grew by. Repricing already-ingested days is not
performed and would require a separate, explicitly versioned migration because provider tiers, cache
semantics and exchange-rate assumptions can change independently of token counts.

The override values are USD per token, so official USD-per-million values are divided by 1,000,000.
`ccusage@20.0.33` exposes only fields named `*Above200kTokens`; those fields are intentionally not
used for GPT-5.x because the current long-context boundary is 272,000 tokens. Do not change that
boundary without upgrading the collector runtime and adding a matching schema test.

For Codex request-level repricing, runtime rules are generated from each catalogue row's explicit
`pricing_json.tiers` context threshold and cache prices. Static rules remain available when the
catalogue is unavailable. A 200,000 threshold can be represented by ccusage's `*Above200kTokens`
fields; a 272,000 or other threshold is never incorrectly mapped to 200,000, and is instead applied
from raw Codex `token_count` events. Once a request is above its threshold, all of its priced input,
output, cache-read and cache-write components use that tier. Fast and priority multipliers are kept
when published or when a matching static rule provides them. These are request thresholds, not model
context-window limits.

Codex session records can use either of two cache representations. In the legacy representation,
`input_tokens` already includes `cached_input_tokens`; in the additive representation,
`cached_input_tokens` and `cache_write_input_tokens` are separate and the positive `total_tokens`
value includes those fields. The collector detects the representation per usage row and does not
add cached input twice. A zero `total_tokens` value is not used as a format discriminator and keeps
the legacy-compatible parsing used by the existing Codex parser. Rows whose billable input,
output, cache-read, and cache-write components are all zero are metadata rows even when a provider
reports a positive aggregate total; they are excluded from request-level repricing.

The source was manually checked on 2026-08-17: the raw payload contained 186 providers and 6,617
model records; after the same validation and token-price normalization used by the Worker, 6,198
priced models were accepted, with `2026-08-16` as the newest model update date.
The raw and accepted counts are an observation of that response, not a catalogue-size guarantee;
the Worker records the actual model count and source update timestamp for each successful generation.
A deployed Worker may temporarily show the previous successful generation until its next due Cron run;
the Worker sync is the mechanism for subsequent discovery, and changes remain visible with their source
metadata rather than being silently rewritten into historical usage rows.
