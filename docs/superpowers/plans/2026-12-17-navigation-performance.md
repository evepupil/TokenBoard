# Navigation Performance Implementation Plan

> **For agentic workers:** Execute inline with test-first verification; independent reviewers run after implementation.

**Goal:** Remove private-user aggregation from public ranking and measure request stages without changing freshness.
**Architecture:** Add one public-user CTE before existing model/source aggregates. Keep cache and HTTP contracts; route-level Server-Timing uses a small shared timing helper.
**Tech Stack:** TypeScript, HonoX, SQLite/D1, Vitest.
**Spec:** `docs/superpowers/specs/2026-12-17-navigation-performance-design.md`

## Global Constraints

- No new dependency, migration, browser data cache, or change to 30-second Worker TTL.
- Preserve viewer highlight, costs, ordering, strict/fallback deduplication and private responses.
- Work on feature branch; do not deploy/push/commit without authorization.
- Daytime: targeted single-worker tests only. Review code with independent agent and Codex.

## Review Focus

- Private/opt-out profiles must never enter source/model aggregates.
- Fallback usage and legacy device replacement must remain identical.
- Anonymous, signed-in, missing-profile, rate-limited and failed requests keep current outcomes.
- Timings never expose credentials/user ids/SQL and errors still propagate.
- Event Timing and navigation completion are distinct, and high host load is not proof of root cause.

### Task 1: Scope leaderboard aggregates

Files: `apps/web/app/features/leaderboards/queries.ts`, `queries.test.ts`, `queries.sqlite.test.ts`.
- [ ] Add failing SQL plan assertion: model/source aggregations read public scoped CTE and strict query uses user/date index instead of date-only global aggregation.
- [ ] Run leaderboard targeted tests, confirm red.
- [ ] Introduce public scoped CTE and join existing final aggregate through it; no schema/return changes.
- [ ] Run every leaderboard test (single worker), verify identical privacy, cost, date, legacy and viewer results.
- [ ] Re-run bounded five-sample SQLite benchmark and inspect plan.

### Task 2: Stage timings

Files: `apps/web/app/lib/server-timing.ts`, corresponding test, dashboard/index and leaderboards/index/fragment route tests and code.
- [ ] Write failing helper test for positive duration, fixed phase names, error propagation, and header serialization.
- [ ] Add helper accepting `Headers`-compatible append callback and async work; measure in finally and rethrow.
- [ ] Wrap session/profile, timezone and summary work with timings; tests assert no-store/status/body unaffected.
- [ ] Run route/helper tests, typecheck and build at constrained concurrency.

### Task 3: Verify and document

Files: CHANGELOG Unreleased, existing spec index, process evidence.
- [ ] Add source-level benchmark evidence and correct previous no-store and INP conclusions.
- [ ] Independently review with agent and Codex; verify each finding before fixing, then re-review.
- [ ] Check git diff/status and close only own browser/resources.

Stale investigation is separately delegated; any confirmed client defect needs its own test-first fix and validation, not a speculative server timestamp bypass.
