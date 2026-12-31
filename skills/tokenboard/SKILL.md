---
name: tokenboard
description: Install and manage TokenBoard AI token usage collection for Claude Code, Codex, Antigravity CLI/GUI/IDE, OpenCode, Pi, Grok Build, DeepSeek Harness and twelve further tool sources. Use when the user asks to install TokenBoard, connect TokenBoard, bind a TokenBoard pairing code, sync AI token usage, preview usage, check TokenBoard status, or set up daily token statistics.
---

# TokenBoard

Use the bundled scripts to install TokenBoard collection on the user's machine. Never print upload tokens. Never upload prompts, completions, file contents, or raw conversation logs.

## Install

When the user provides a pairing code, run:

```bash
TOKENBOARD_CODEX_BATCH_SIZE=200 node scripts/setup.mjs --pairing-code <pairing-code> --base-url <tokenboard-base-url>
```

Optional flags:

```bash
--base-url https://tokenboard.example.com
--timezone <iana-timezone>
--device-name "Codex Desktop"
--schedule-times 09:00,12:00,18:00,23:00
--skip-collector
--skip-schedule
--skip-hook
--skip-initial-sync
--repo-ref <default-branch>
--client binary
--release-repo OWNER/REPO
--release-tag TAG
--release-base-url URL
--use-device-link
```

The released Go client is the only client: a new install downloads one release
tarball into `~/.tokenboard/bin/tokenboard` and needs no git checkout and no
`pnpm install`. The TypeScript collector (git-mode client) was retired in
v0.6.0 and its package removed in v0.7.0 (issue #59): setup, sync and
install-collector refuse an install that
resolves to it — `--client git`, a recorded `clientType: "git"`, a legacy
checkout with no recorded clientType, or a `perSource` map that resolves
entirely to the checkout — with one message carrying the migration steps; a
mixed `perSource` map installs the binary and sync refuses only the sources
still mapped to `ts`/`git`. Migrate with
`node scripts/upgrade.mjs --to-binary`; the frozen rollback point is the
upstream branch `ts-collector-final` (v0.5.0), a complete pre-fail-closed tree
kept but never moved. A fork or mirror deployment names its own feed with
`--release-repo`/`--release-base-url` (and `--release-tag` to pin); a
non-default `--repo-url` or a pinned `--repo-ref` now resolves to the retired
checkout client and is refused, while a default-branch `--repo-ref` is still
accepted and keeps the skill checkout on that branch. Nothing migrates a git
install automatically any more (the v0.6.0 checkout-upgrade auto-migration was
removed in v0.7.0): a machine still resolving to the git client is refused
until `node scripts/upgrade.mjs --to-binary` is run by hand. The Go client's
upgrade channel is the release feed rather than the repository branch, and it
refreshes this skill tree from the same release after a successful
self-update.

`--base-url` must be `https`; `http` is accepted only for a loopback host
(`localhost`, `127.0.0.1`, `::1`). The pairing code and the returned upload token
travel over that URL, so setup refuses a plain-`http` remote before any credential
is sent and exits with a one-line error.

> **The default binary feed publishes releases.** `--to-binary` and `self-update` point at
> `evepupil/TokenBoard` (`defaultReleaseRepo` in `client-binary.mjs`); its latest release is
> v0.11.0 (2026-12-31). To use a custom mirror or pin one release, pass `--release-repo` /
> `--release-tag` / `--release-base-url` (or the matching `TOKENBOARD_RELEASE_*` variables).
> A feed passed explicitly is recorded for later self-updates; switching back to the default
> is explicit too — `--release-repo evepupil/TokenBoard` clears a recorded repository and
> the inline empty form `--release-base-url=` clears a recorded base URL. A re-install with
> no feed flags keeps whatever the config records.
>
> `--release-base-url` must be `https`; plain `http` is accepted only for a loopback host
> (`localhost`, `127.0.0.1`, `::1`). A remote `http` feed would let an on-path attacker
> replace both the tarball and the checksums that vouch for it. A mirror that needs
> basic auth may put `user:token@` in the URL; the skill sends it as an `Authorization`
> header to that host only, never inside a request URL. The feed is recorded in
> `config.json` (mode 0600) so later self-updates can authenticate, and every
> display — `status` output, errors, logs — redacts the credential.

Rolling an install back from `binary` to `git` was retired with the collector
in v0.6.0: every entry point refuses a git-mode resolution (see the retirement
note under Install), so a `clientType: 'git'` written into the config no longer
runs anything. The rollback reference is the frozen `ts-collector-final` tree
(v0.5.0), installed and run explicitly rather than through this skill. When
editing the config for other fields, do not hand-write `clientType` at the
root: with `activeServer`/`servers` present it is profile-scoped and a
root-level edit is silently overridden on read; `mergeConfig` updates the root
and the active profile together.

After setup, report whether config was written, schedule was installed, and initial sync succeeded. Do not show `uploadToken`.

New clients store credentials by TokenBoard server origin under `servers` and mirror the active profile to the legacy top-level `endpoint`, `uploadToken`, `deviceId`, `installationId`, and `timezone` fields. Re-running setup for a private or official server should update only that server profile while preserving credentials for other TokenBoard servers.

When the server returns an install claim, setup writes `~/.tokenboard/device-link.json` with mode `0600`. Treat this file as sensitive local recovery state. Never print, copy, upload, or paste its `installClaim`; status output only reports whether the file exists.

If config is missing but `device-link.json` is still present, setup can explicitly request a reconnect pairing code with `--use-device-link` or `TOKENBOARD_USE_DEVICE_LINK=1`. This sends only `deviceId`, `installationId`, and the install claim to `/api/v1/device/reconnect-pairing-codes`; a successful exchange invalidates the old install claim, and failure must stop setup instead of silently creating a new logical device.

When the Web UI rotates an upload token, it shows the new token once together with macOS/Linux/Git Bash and Windows PowerShell `rotate-token.mjs` commands. Run the platform-matching command on the matching client machine to update only the matching server profile in `config.json` and refresh `device-link.json`. Do not paste the rotated token or install claim into chat logs, screenshots, docs, or unrelated terminals. If the command says the server profile is missing, stop and reconnect the device instead of creating an ad hoc config.

Install prompts generated by the TokenBoard web app include `--timezone` from the browser's
detected IANA timezone unless the user edits the form. If the flag is omitted, `setup.mjs` falls
back to the local Node.js `Intl.DateTimeFormat().resolvedOptions().timeZone` value.

The web install prompt clones or updates `https://github.com/evepupil/TokenBoard.git` into `~/.tokenboard/TokenBoard` only so these scripts exist; setup itself installs the released Go binary from its release feed (no checkout, no `pnpm install`), writes or updates the active server profile in local config, installs the daily schedule and notifier hooks unless skipped, and runs a full-history initial sync unless skipped. Do not change the initial sync to a 7-day window unless the user explicitly asks. Codex history is processed in batches during full scans; use `TOKENBOARD_CODEX_BATCH_SIZE=200` by default, lower it only when the user needs lower peak resource usage. Each temporary Codex scope accepts at most 4 GiB for one session file and 4 GiB total for one batch. A larger JSONL file is handled by a bounded streaming metadata projection that retains only session/model and token metadata; the projected output remains subject to the batch limit. Oversized rows without usage or subagent metadata may be skipped with a warning, while malformed input, unknown oversized record types, oversized usage rows, and projection output over the batch limit fail explicitly. `--package-manager` retired in v0.7.1 together with the config surface it fed: the flag is no longer validated or recorded (a legacy recorded value in an existing config round-trips untouched), and nothing installs or collects through a package manager. `--repo-url`/`TOKENBOARD_REPO_URL` and pinned `--repo-ref`/`TOKENBOARD_REPO_REF` values select the retired checkout client and are refused; a fork or mirror publishes its own release feed and passes `--release-repo`/`--release-base-url` (with `--client binary` when a recorded pin would otherwise resolve to the checkout). A default-branch `--repo-ref` (master/main) is still accepted and keeps the skill checkout on that branch, so preserve it when a web install prompt includes one.

For diagnosing Codex hook collection cost without exposing session paths, set `TOKENBOARD_COLLECTOR_DIAGNOSTICS=1`. The collector then reports canonical attribution cache hits/misses and the number of files in a narrowed canonical scan; unset the variable for the default quiet behavior.

When setup uses `--skip-initial-sync`, or an explicit bounded `--since` value other than `all`, it warms hook cursors before installing hooks. This keeps the first hook event from doing the historical backfill that the user skipped or bounded. A full-history initial sync does not need cursor warming.

Notifier hooks are recommended but optional. Use `--skip-hook` only when the user does not want setup
to change Codex or Claude Code config during initial install. To install hooks later, run:

```bash
node ~/.tokenboard/TokenBoard/skills/tokenboard/scripts/install-hook.mjs --source all
```

Default `--source all` installs Codex and Claude Code hooks only. Use `--source codex` or `--source claude-code` for a single notifier integration. Antigravity CLI status line capture is a separate explicit opt-in because it updates the visible agy status line command:

```bash
node ~/.tokenboard/TokenBoard/skills/tokenboard/scripts/install-hook.mjs --source antigravity-cli
```

Antigravity collection has three source values: `antigravity-cli`, `antigravity`, and `antigravity-ide`. Scheduled or manual `--source all` syncs read available local Antigravity history metadata for all three products. Antigravity CLI token totals are derived only from `~/.gemini/antigravity-cli/conversations/*.db` `gen_metadata.data`. Its optional `statusLine.command` handler writes a bounded sanitized local diagnostic log, but that log is not collector input and never affects uploaded snapshots. Standalone Antigravity and Antigravity IDE read SQLite metadata when present and use a bounded local language-server metadata projection for `.pb`-only histories. Direct `.pb` decoding remains out of scope.

OpenCode, Pi, Grok Build and DeepSeek Harness are collected from each tool's own local usage records: `opencode` reads `~/.local/share/opencode/opencode.db`, `pi` reads `~/.pi/agent/sessions`, `grok-build` reads `~/.grok/{sessions,archived_sessions}`, and `deepseek-harness` reads `~/.dsh/sessions`. These four install no notifier hook and are not part of hook-mode syncs; a scheduled or manual `--source all` sync reads them when the tool is installed and skips it when it is not. Only token counts, model ids and timestamps are read — never prompts, replies or local paths. Grok Build reports no cost, so its usage uploads `costUsd: 0` and every surface labels the cost as unavailable. DeepSeek Harness is not one of those cost-unavailable sources: the server widened with `serverVersion 0.6.0`, and from client v0.10.0 every DSH event is priced from the built-in catalogue at its own timestamp, so the DeepSeek peak/off-peak schedule (`deepseek-v4-pro` / `deepseek-v4-flash`) is applied per event instead of one rate for the whole day, and every other model is priced from its static catalogue row. An event whose model has no catalogue price contributes nothing to the row's cost and marks it `unpriced: true`, which every surface then shows as a lower bound rather than as a free price; the diagnostic for it prints at most once per model per run, and only when `TOKENBOARD_ENDPOINT` is set. Rows that older clients uploaded stay at `costUsd: 0` with no marker until a later sync re-collects the same `(date, model)` and overwrites it, so rows outside the rescan window still read as an exact zero — the separate backfill marks those historical rows `unpriced` and turns them into the lower-bound display. To pin your own DSH rates, use `commands["dsh daily"].pricingOverrides` in `TOKENBOARD_CCUSAGE_CONFIG`.

Twelve further sources are read from the tools' own stores in process, matching what `ccusage` 20.0.33 reports: `amp`, `droid`, `codebuff`, `hermes`, `goose`, `kilo`, `copilot`, `gemini-cli`, `kimi`, `qwen`, `openclaw`, and `zcode`. They install no hook, take no `--until` window, and report their own cost. A tool that is not installed is not an error: the source contributes nothing to that run. The Go client never downloads or runs `ccusage`.

The status line handler reads bounded stdin, writes sanitized local JSONL, and never uploads or starts sync from the foreground status line process. Antigravity history collectors must only persist or upload token counts, model, timestamp, source, cost placeholder, and dedupe hashes. They must not persist or upload prompt text, completion text, cwd, workspace, email, plan_tier, tool arguments, file paths, raw conversation IDs, or raw history blobs. The status line JSONL still contains stable hashed conversation IDs, so treat `~/.tokenboard/antigravity-cli-statusline.jsonl` as a private local state file. Do not parse Antigravity logs, `/credits`, or `/usage` as TokenBoard upload sources. Antigravity cost is unavailable for all three sources; snapshots use `costUsd: 0` and UI/report output must label that cost as unavailable.

The default schedule is `09:00,12:00,18:00,23:00`. When the user asks for custom times, require `HH:MM` 24-hour values and pass them through `--schedule-times`. The scheduler target is platform-specific:

- macOS: `~/Library/LaunchAgents/com.tokenboard.daily-sync.plist`
- Linux: `~/.config/systemd/user/tokenboard-daily-sync.timer`
- Windows: one `TokenBoardDailySyncHHMM` scheduled task per configured time

The installed schedule runs `sync.mjs --mode sync --scheduled`; the sync resolves its source at run time from the config `source` field (default `all`), so editing that field retargets scheduled syncs without reinstalling the schedule.

If the user pasted a TokenBoard install prompt from the website, follow the prompt and run the included setup command. Treat pairing codes as short-lived secrets and do not repeat them unless needed to execute setup.

## Sync

Daily and manual sync default to a 7-day lookback window. `--since` accepts `YYYYMMDD` or
`YYYY-MM-DD` for every source. Use `--since all` only when the user explicitly asks for a
full-history backfill.

After upgrading a collector with a large Antigravity CLI SQLite history but no completed full-history
baseline, a bounded Antigravity CLI scan fails explicitly rather than report a partial or incomplete result.
Run one `node scripts/sync.mjs --mode sync --source antigravity-cli --since all` after confirmation;
do not delete the existing cursor or configuration to bypass that check.

Sync runs a lightweight upgrade first by default: the Go client's own `tokenboard self-update` (see below), then collection. Hook syncs do not run this upgrade path; they only enqueue and reconcile usage. The v0.6.0-era checkout upgrade (git fetch/pull plus `pnpm install` from the configured repository, with a ZIP archive fallback) was removed in v0.7.0 — `upgrade.mjs` now only migrates a checkout install with `--to-binary`. If the self-update fails, treat it as a warning unless sync itself fails. For troubleshooting only, skip the upgrade with `--skip-upgrade`, `TOKENBOARD_SKIP_UPGRADE=1`, or `TOKENBOARD_AUTO_UPGRADE=0`.

The sync runs the Go client's own `tokenboard self-update`, which downloads the latest release, verifies it against the release's `checksums.txt`, and swaps it in only after the new binary has answered `version`. After the binary swap the client refreshes this skill tree from the same release (keeping a backup); a failure only warns. The client's integrity check stays `checksums.txt` alone: release assets from the first tag after v0.5.0 onward also carry GitHub build provenance attestations, but no client code reads them — verifying provenance is an out-of-band `gh attestation verify` check documented in the repository README on GitHub. If the skill tree lives inside a git checkout — every official install runs setup from a clone — nothing is overwritten: the checkout is fast-forwarded instead (`git pull --ff-only`, only the standard `~/.tokenboard/TokenBoard` checkout, never some other repository the directory merely sits inside), and a checkout that cannot fast-forward only warns. A tree outside any checkout receives the release's `tokenboard_skills.tar.gz` directly (from the first release that ships that asset). Machines still frozen at v0.4.0 (no skill-refresh channel at all, and the checkout-upgrade channel removed in v0.7.0) need a v0.5.0-or-later binary to perform the swap — for a machine frozen at 0.4.0 that is any release from v0.6.0 on — or a manual `tokenboard self-update skill` / checkout pull after installing v0.5.0. To move a git-clone install to the released client, run `node scripts/upgrade.mjs --to-binary` — it is the only command `upgrade.mjs` still runs (no flag prints this guidance and exits nonzero): it installs the current release, flips `clientType`, and moves the launcher, notify handler and an installed schedule entry off the checkout; the checkout stays on disk, but the `clientType: 'git'` rollback switch itself was retired in v0.6.0, so the frozen `ts-collector-final` tree (pre-fail-closed, receiving no further fixes) is the git-mode rollback reference. To roll the binary itself back, pass `--tag` to `tokenboard self-update` (the pin applies to that run and is not persisted).

`perSource` was the per-source rollout switch during the Go migration: a map such as `{"perSource": {"pi": "go", "codex": "ts"}}` chose a client per source. Entries accept `go`/`binary` and `ts`/`git`, but `ts`/`git` entries were retired with the collector itself (issue #59; the package was removed in v0.7.0) — sync refuses those sources until the map is cleaned (or dropped entirely; the binary is the only client). A named `--source` follows its own entry; an unmapped source keeps the machine-wide `clientType`. An `all` run collects everything with a single client, so it refuses a map that disagrees with `clientType` rather than silently running one client for both — sync each source separately while the map is mixed, and clear it once everything has moved. `status.mjs` prints the map as written.

`gatewayRouting` is the stage-2 gateway routing attribution switch recorded in `config.json` as `"on"` or `"off"` (absent means off). Record it with `node scripts/setup.mjs --base-url <tokenboard-base-url> --gateway-routing on` (or `off`; re-running setup without a pairing code updates the saved profile) — `sync.mjs` translates it to `TOKENBOARD_ROUTING` on every run for the scheduled, manual and hook launch paths, so no scheduler file needs reinstalling; an inherited `TOKENBOARD_ROUTING` still wins (an inherited value that is empty or blank counts as unset, and on Windows any casing of the name counts as the same variable). A misspelled value fails setup — before any pairing code is consumed — and sync, loudly instead of running off. Enabling renames routed calls to the model the gateway ledger says answered (magpie / CC Switch) and books the decision in `routing.json`; before rolling back to a client without routing, switch it off first or the old alias rows get re-uploaded next to renamed dates. `status.mjs` reports the switch in the form sync will apply (`" ON "` reads as `on`) and prints `invalid` for a value sync refuses to run, rather than omitting it. On a machine whose ledger outgrew the 2-second per-round read budget, record `"gatewayRoutingBudgetMs": 30000` in `config.json` (an integer from 2000 to 60000; sync translates it to `TOKENBOARD_ROUTING_LEDGER_BUDGET_MS` on every launch path, same inheritance rule; an out-of-range value fails sync instead of being silently clamped, and there is deliberately no setup flag — it is a troubleshooting knob). A one-off manual run can set `TOKENBOARD_ROUTING_LEDGER_BUDGET_MS` in the environment instead; the config file exists because scheduler and hook runs never see a shell export. A round that hits the budget still uploads, it just makes no new renames that round (`ledger-budget`).

The upgrade no longer touches a checkout's worktree: the JS-side checkout upgrade (and its dirty-worktree stop) was removed in v0.7.0. The Go client's `git pull --ff-only` for a checkout-resident skill tree refuses a dirty, diverged or detached checkout with a warning and leaves it untouched; resolve or preserve the local worktree to resume receiving skill updates there.

For legacy multi-profile Codex configuration, `CODEX_HOME` remains a comma-separated list. If a single home path itself contains a comma, use the unambiguous `TOKENBOARD_CODEX_HOMES_JSON` environment variable with a non-empty JSON array of paths instead; do not put that path in `CODEX_HOME`.

Do not run `upgrade.mjs --to-binary` (or any manual upgrade) from notifier hooks. Hook-triggered syncs pass `--hook` to `sync.mjs`; this is the supported boundary that disables auto-upgrade during Codex or Claude Code session-end events. Antigravity CLI status line capture does not trigger hook sync; scheduled or manual sync reads local Antigravity history metadata.

Scheduled, manual, preview, and hook collection share one local sync lock. The coordinator holds that
lock while its hook child collects, so the child must not try to acquire it again. Signals that arrive
during a running hook are retained and handled by one cooldown-delayed trailing run rather than
starting repeated immediate reconciliations.

The hook-only cooldown defaults to 15 minutes to avoid repeatedly reconciling a large active Codex
history. Set `TOKENBOARD_NOTIFY_COOLDOWN_MS` to an integer number of milliseconds from `60000`
through `7200000` to tune the maximum delay after the most recent successful TokenBoard reconciliation when
no shared sync lock is contended; hook hosts cannot inject that env var reliably, so the same
range can be configured durably as the `notifyCooldownMs` key in the TokenBoard config file
(env wins when both are set). The hook handler persists its signal before the background notifier
validates this setting; shared lock timeouts still schedule a one-minute retry.

A hook trigger that lands within half an hour of a scheduled sync time is skipped. The schedule
times come from the config file's `scheduleTimes` (what `setup.mjs --schedule-times` writes) or
`TOKENBOARD_SCHEDULE_TIMES`, and are compared in the machine's local time because launchd, systemd
and the Windows task scheduler all fire on local wall-clock time. The scheduled run scans
`config.source` — `all` by default — so it collects the same usage the skipped hook would have; the
skipped trigger's signal stays queued for the next hook run to acknowledge.

A hook trigger is also skipped while the host reports resource pressure: free memory under 10%,
swap at or above 90% used, Linux I/O PSI at or above 60, or load average over two per CPU. The
signal is queued the same way and the scheduled run, which is never gated, collects it. The
load rule uses the smaller of the 1- and 5-minute averages, so a single compile or install does
not starve the hook for the evening while a genuinely saturated machine is still deferred.

Memory, swap and I/O are hard signals: a real breach always defers. A hard probe that answers without
producing a reading is not evidence of health, but it is not evidence of pressure either, so the guard
answers two questions separately — this round defers only for a real breach, and the waiver a soft
breach buys requires the hard signals to have actually answered. Refusing that waiver is reported
under its own reason `hard-signals-unreadable`, which is how an operator tells "the host is busy" from
"we could not tell". A signal the machine genuinely does not have is not a failed probe: macOS
answering `total = 0.00M` (swap turned off), Linux with `SwapTotal: 0` or a kernel without PSI, and
Windows having no load average are recorded as not applicable and collect as normal. On macOS the swap
probe tries `/usr/sbin/sysctl`, then `/usr/bin/sysctl`, `/sbin/sysctl` and the bare name. The accepted
residual is stated rather than hidden: a host whose hard probes stay broken *and* which really is busy
still never collects from a hook (the scheduled run is the backstop), because starting a multi-GB scan
on an unverified floor is the worse bet — and it is diagnosable rather than silent.
`recentRuns.hardEvidenceMissing` names the signals that failed to answer at some point inside
**the recent 7-day window** (a union over the window, not the current state: the field keeps appearing
after the probe recovers, until that failure ages out of the window), and `hard-signals-unreadable`
counts in `skippedReasons`. Windows has no soft signal at all, so a dead memory probe there surfaces
only through those two fields. A waiver whose budget file cannot be written is not granted at all: `waiver-unavailable`. Load is a soft signal: it is not enough
to defer a run once nothing has been collected for 48 hours (a machine with no usable record at
all counts as having reached that point), because on a permanently loaded host the soft signal
alone means the hook never runs. A probe that throws fails open, so the guard itself never becomes a
reason to collect nothing; a probe that answers without a reading does not block an idle machine but
does cost a soft breach its waiver, and its signal name is reported.
Thresholds are tunable with `TOKENBOARD_RESOURCE_MEMORY_FREE_MIN_PERCENT` (default 10),
`TOKENBOARD_RESOURCE_SWAP_USED_MAX_PERCENT` (default 90), `TOKENBOARD_RESOURCE_IO_AVG10_MAX`
(default 60), `TOKENBOARD_RESOURCE_LOAD_PER_CPU_MAX` (default 2, fractions allowed),
`TOKENBOARD_RESOURCE_STALE_AFTER_MS` (default 172800000 — 48 hours; past this much time with nothing
collected the soft signal stops deferring) and `TOKENBOARD_RESOURCE_WAIVER_GAP_MS` (default 1800000 —
30 minutes; the minimum spacing between two soft-signal waivers, so one starved window buys a bounded
number of scans). `TOKENBOARD_RESOURCE_GUARD=off` disables the guard. All seven, including
`TOKENBOARD_RESOURCE_GUARD`, are environment variables only — unlike `notifyCooldownMs` and
`notifyFailureBackoffMs`, none of them has a config.json key, so writing one into the config file
does nothing. "Nothing collected" counts both
writers: a finished scheduled run that did not skip this source resets the window too. Each granted
waiver is recorded in `starvation-attempt.json` under the config directory, separately from
`last-failure.json`, so losing a lock race never triggers the endpoint failure backoff.

A hook run that fails for a reason a rerun would repeat (an unreachable endpoint a TLS
handshake cannot complete, a broken provider) writes a private failure checkpoint, and further
hook triggers wait ten minutes instead of rescanning and failing again. The signal stays queued
and the scheduled sync is never gated; a run whose failures were all transient (a busy collector
lock) writes no checkpoint and keeps its own one-minute retry, while a mixed run — one source down
and one transiently busy — waits out the backoff. A checkpoint that cannot be written is recorded
in the run log as `failureCheckpointError`. Tune the wait with
`TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS` or the `notifyFailureBackoffMs` config key (60000-7200000,
or 0 to disable).

When a scheduled sync cannot acquire that lock within its timeout, it writes a private deferred
retry state under the TokenBoard config directory and performs a bounded in-process retry. The retry
attempts only lock contention, makes at most five attempts with a one-minute delay after each
continued lock contention, skips the self-update, and stops immediately on a collector error.
`status.mjs` exposes the retry phase and attempt count without printing local paths or error details.

The collector records a rate-limited or overloaded server's own `Retry-After` floor in
`upload-deferral.json` (shared by both clients, until one day out, cleared by a successful upload).
The scheduled retry honours it: before each attempt it reads the floor and, when it is within five
minutes, waits until that instant instead of the fixed delay; a longer floor ends the retry chain as
`deferred` (`nextRetryAt` names the instant, exit 0) and the next natural trigger retries, with the
snapshots still queued in the cursor. The collectors themselves never refuse to upload because of
the file — each natural trigger still makes one attempt, so recovery is immediate once the window
passes.

`notify.cjs` coalesces pending work by source and starts at most one detached dispatcher while an
existing dispatcher or cooldown trailing process is alive. The legacy signal file is used only when
atomic queueing fails, and that failure remains visible. For verified append-only Claude Code and
Codex JSONL files, hook cursors read only the appended suffix and reconcile only the newly affected
dates; legacy cursors without the file hash or trailing-newline marker, truncation, or replacement use the
full-file path.

Bounded Antigravity syncs retry up to 30 older pending daily-model groups per run. A successful
upload acknowledges only the groups included in that upload, so an interrupted or partial run does
not discard older local usage.

After acknowledgement, Antigravity CLI retains recent SQLite event identities for incremental
reconciliation and compacts older identities behind a persisted frontier. If a bounded scan finds an
unknown SQLite event at or before that frontier, it stops and requires `--since all`; it never
silently adds the event to a compacted total. `--since all` rebuilds canonical daily-model snapshots
from SQLite rather than adding a local aggregate. This preserves idempotent collection without raw
conversation identifiers or unbounded cursor state.

Preview without upload:

```bash
node scripts/sync.mjs --mode preview --source all
```

Upload:

```bash
node scripts/sync.mjs --mode sync --source all
node scripts/sync.mjs --mode sync --source all --since all
```

Manual migration of a checkout install (the only command `upgrade.mjs` still
runs; the automatic self-update needs no manual step):

```bash
node scripts/upgrade.mjs --to-binary
```

If a Codex session file disappears between scan and copy, the collector should warn on stderr and
continue with the remaining session files. Treat non-ENOENT copy failures, provider command
failures, or upload failures as real failures that need debugging.
Missing Antigravity local history is optional in `--source all` syncs. Malformed installed Antigravity history metadata is a real failure that must be debugged instead of silently discarded. The optional status line log remains private local diagnostic state and is not parsed by the collector. In hook mode, real parse or validation failures should fail fast while unavailable Antigravity products remain optional.

## Status

Check local config and installed schedule metadata:

```bash
node scripts/status.mjs
```

If the binary is already current but the skill tree is missing or damaged, the automatic refresh has nothing to trigger: run `tokenboard self-update skill` explicitly (add `--tag` to pin a release). It refuses a skill tree inside a git checkout unless `--force` is passed, because the swap would leave that worktree dirty and block future upgrades.

When the hook has been deferred repeatedly without any collection, `recentRuns` adds
`skippedSinceLastSuccess`, `skippedSinceLastSuccessReasons`, `lastSkippedAt`, `lastSkippedReason`,
`lastSuccessAt` (plus `lastSuccessInFuture` when that record is ahead of this clock),
`starved` and a one-line `notice`; a round that bought a waiver records
`starvationWaiver`, and the signals that were not answering are aggregated as
`hardEvidenceMissing` (signal names seen inside the recent 7-day window — a union, so it does not
claim the probe is broken right now; names only, never paths or error text, with anything unrecognised counted as
`hardEvidenceMissingOther`). Those keys appear only when there is something to
report, so a normally throttled week keeps the shape it had before. A success record stamped ahead of
this clock is not treated as a recent collection: the starvation notice still fires, `lastSuccessAt`
keeps the recorded value verbatim, and the record gains `lastSuccessInFuture: true` so a reader does
not have to compare dates to learn the value cannot be trusted. The two waiver-safety causes
`hard-signals-unreadable` and `waiver-unavailable` are counted there by name, which is what makes a
silently unreadable probe or a read-only state directory visible rather than a run-log field nobody reads.

The JSON output includes configuration-presence flags, `clientType` (`git` or `binary`), `scheduleTimes`, the recorded `gatewayRouting` switch when set (normalized, or `invalid` when sync would refuse it) with its `gatewayRoutingBudgetMs` when set, device-link presence, and hook status, including `antigravityCli`. A deprecated install (a git-mode client — recorded `clientType: git` or a detected checkout — or any `perSource` entry still on `ts`/`git`) also reports `tsCollectorDeprecated` with a `message` and shape-specific `migrate` guidance (the upgrade command for a git client; the profile-scoped perSource cleanup for map-only installs; issue #59: setup, sync and install refuse the git client since v0.6.0). It must not print upload tokens, install claims, device identifiers, endpoints, local paths, or error text. `scheduledSync` answers "was this round complete" with two separate columns and they are never merged: `degradedSources` means a source delivered nothing, `partialSources` means a bounded walk passed over items of a source that otherwise delivered most of the tree (reason is a join over the closed words `depth`, `entries`, `rootcut`; the count is pruned **items** - a skipped directory or a single log whose read was denied - not directories, and not a measure of lost usage). A partial line this skill cannot fully name - a source slug or a category word from a newer client - is never dropped quietly: it increments `partialOther`, a count with no text attached, which also forces `complete: false` and makes the coverage gate refuse the row. `complete` is true only when both are empty, and is absent when the row carries neither marker, because absence means "nobody watched this round", not "nothing was lost". That reading is version-bounded, and the boundary is now a released version: v0.11.0 is the first client release that prints `Partial <source> source: scan gap (…)`, so on v0.11.0 or newer an empty `partialSources` means "watched, nothing pruned", while on v0.10.0 and earlier the client never prints such a line, the empty array there means "nobody reported", and `complete: true` must not be read as "not pruned". The version-capability gate that would tell the two apart from the row itself - a client below that version not writing the `partialSources` key at all - is still not implemented (tracked separately, see `docs/specs/go-client-spec.md` §3 item 5). The three consumers are asymmetric by design: reporting and "did the nightly run already cover this queued hook signal" both treat a pruned round as incomplete (the cut region is what the hook still owes, and crediting it would drop the signal forever; the accepted cost is one extra retry scan - and when the pruning is steady, such as an over-deep directory that stays in place, those retries do not converge and are bounded by the nightly window (roughly one retry per window) rather than catching up; the tree has to be removed at the source), while the starvation clock still counts such a round as a collection - otherwise a host pruned every day would buy a multi-GB scan every waiver gap. An active upload pause appears as `uploadBackoff` (instants and counts only), and an active server `Retry-After` floor appears as `uploadDeferral` keyed by source with `resumeNotBefore`. Keys that are not one of the 21 usage sources (or `all`) are never echoed: they collapse into a single `other` entry carrying `count` and the latest instant, so a hand-edited state file cannot put a path or a credential into this report, and folding a name away cannot shorten a reported pause.

For a `clientType: binary` install it also reports a `client` block: whether the client is present on disk and its version, plus `ccusagePresent`/`ccusageVersion` for a `ccusage` copy an earlier release left beside it (the client no longer installs or uses one). A missing client or a version that does not match what the config claims is the signal that the install is not what the config claims; `status.mjs` reports the versions but does not print the paths they live at.

Notifier hooks use `~/.tokenboard/bin/notify.cjs` and only enqueue a background sync signal. They must not run `ccusage`, scan files, or upload in the foreground hook process. On Windows, every process spawned by the notifier must set `windowsHide: true` so hook execution does not open a console window.

Antigravity status line capture uses `skills/tokenboard/scripts/antigravity-statusline.mjs` and writes `~/.tokenboard/antigravity-cli-statusline.jsonl`. It must not use `~/.tokenboard/bin/notify.cjs`.

Hook sync sets `TOKENBOARD_HOOK_MODE=1`. In that mode the collector uses local cursor files in
`~/.tokenboard` to parse only new or changed Codex and Claude session JSONL files. Upload failures
leave cursor entries pending so the next hook can retry. The parser only identifies affected
usage dates; uploaded snapshots are recomputed in process for exactly those dates.

Codex session roots may be symbolic links when the target is explicitly configured. Set
`TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON` to a JSON array of approved real directories, for example
`["/Volumes/Work/CodexArchive/archived_sessions"]`. The collector resolves only `sessions` or
`archived_sessions` root links whose target is inside one of these directories; nested directory or
file links remain rejected. Setup persists this value with
`--codex-symlink-roots-json '["/path/to/approved/archive"]'`. Missing, malformed, or out-of-bound
targets fail the sync with a diagnostic instead of falling back to unrestricted traversal.

Scheduled runs write private `scheduled-sync-state.json` (or a source-suffixed state file for a
non-`all` source) next to the config. `status.mjs` reports only its source, lifecycle status,
timestamps and exit code; private error details remain local.

## Uninstall

Remove only the daily schedule by default:

```bash
node scripts/uninstall.mjs
```

Remove the local config file and installed notifier hooks, while keeping the collector checkout and `device-link.json`:

```bash
node scripts/uninstall.mjs --remove-config
```

This keeps the installed binaries as well: a `clientType: binary` install leaves `bin/tokenboard` (and any `bin/ccusage` an earlier release installed) in place, because only the config file and the hooks are named for removal. Use `--remove-config-dir` to take the whole config directory (and with it the binaries) away.

```bash
node scripts/uninstall.mjs --remove-config-dir
```

Remove the schedule, notifier hooks, collector checkout, local config, and `device-link.json` when the user asks for a full uninstall:

```bash
node scripts/uninstall.mjs --all
```

Scheduled runs write logs to `~/.tokenboard/logs/daily-sync.out.log` and `~/.tokenboard/logs/daily-sync.err.log`. Rotated logs are capped at 1 MiB and kept for 7 days.

## Troubleshooting

- If Node is older than 22.23.4 (22.x) / 24.22.1 (24.x) / 26.12.1 (26.x), the scripts print a warning and keep running — do not treat it as a failure. Recommend upgrading Node.js, because older releases carry known TLS and decompression vulnerabilities and sqlite/zstd-backed sources may fail to collect. If Node is missing entirely, ask the user to install Node.js.
- If the collector cannot reach the configured TokenBoard base URL, ask the user to configure proxy environment variables or verify the TokenBoard custom domain.
- If pairing fails, ask the user to generate a new pairing code from TokenBoard.
