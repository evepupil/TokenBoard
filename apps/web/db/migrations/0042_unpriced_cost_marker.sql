-- Separate an unknown zero cost from a genuine free price.
--
-- A snapshot whose model found no price row used to record `cost_usd = 0`
-- indistinguishably from a model the tables list for free, so every surface
-- presented the unknown as "$0.00". Snapshots now carry a true-only `unpriced`
-- marker (usage-core schema), and these columns persist it per device row and
-- per (user, date, source, model) summary row. On the summary the flag is the
-- OR over the contributing device rows: one unpriced device makes the
-- aggregate's cost incomplete.
--
-- Existing rows default to 0, which reads as "this row's cost is a price" —
-- the only honest backfill, because which historical zeros were unpriced is
-- unknowable now. Rows the client re-scans and re-derives self-correct through
-- its next upload: the marker is part of the snapshot hash, so a re-derived
-- unpriced day produces a different hash and rewrites the row (the accepted
-- re-price semantics of the native-client design, D7 §9.4.1). Rows the client
-- only carries in its hook cursor cache are re-uploaded unchanged and keep the
-- old accounting until a full re-scan.
--
-- Expand-contract: the previous Worker never names the column, so it keeps
-- running unchanged against this schema (the default fills its INSERTs); the
-- new Worker names it, and deploy.mjs applies migrations before publishing.
ALTER TABLE daily_usage
  ADD COLUMN unpriced INTEGER NOT NULL DEFAULT 0;

ALTER TABLE daily_usage_summary
  ADD COLUMN unpriced INTEGER NOT NULL DEFAULT 0;
