#!/usr/bin/env bash
#
# check-deps.sh — the ccusage dependency gate (docs/specs/go-client-spec.md §5).
#
# ccusage publishes no schemaVersion and no machine-readable changelog, so a
# change to its --json output is silent until a collector mis-parses it and
# uploads wrong numbers. This gate is the only line of defence: it runs a fixed
# fixture tree through the collector's own invocation and diffs the result
# against recorded goldens.
#
# The tool-source goldens are the contract the Go client's in-process adapters
# are written against. Since S5 (2026-11-10) the client no longer runs ccusage:
# this gate now protects the frozen 20.0.33 the goldens (and the adapters'
# own fixtures) were minted from. The binary comes from the workspace install
# because packages/collector's tombstone still declares the dependency; the
# day that dependency goes, so does this gate's binary.
#
# The adapter goldens minted by the per-adapter generators (gen-claude-goldens,
# gen-codex-goldens, gen-native-pricing-goldens, gen-tool-goldens,
# gen-copilot-goldens) are frozen: since v0.7.0 the Go tests self-validate
# against the committed bytes, and CI no longer re-mints them through this
# script (issue #59 — the TypeScript collector that used to be their
# reference implementation is gone). Re-mint one by hand only after a
# deliberate, reviewed change to the adapter or its fixtures, using the recipe
# in its script header.
#
# Usage:
#   scripts/check-deps.sh                      # verify against the goldens
#   scripts/check-deps.sh --update             # re-mint goldens after review
#   CCUSAGE_BIN=/path/to/ccusage scripts/...   # test a specific binary
#
# Exit codes: 0 in agreement, 1 drift or a setup failure.

set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
golden_dir="$repo_root/clients/go/testdata/ccusage-golden"
collector_dir="$repo_root/packages/collector"
config_path="$repo_root/clients/go/internal/pricing/ccusage.json"

update=0
if [[ "${1:-}" == "--update" ]]; then
  update=1
elif [[ $# -gt 0 ]]; then
  echo "usage: $(basename "$0") [--update]" >&2
  exit 1
fi

# The expected version is the version the goldens (and the frozen pricing
# corpus) were minted from, pinned here as a literal. It used to be read from
# the TypeScript collector's dependency pin; issue #59 stage 2 narrowed the
# gate to what it still needs — the corpus version — so a change to the
# retiring package's dependency no longer moves this gate. Bumping the
# version is a deliberate act with an ordered procedure: update this literal
# and the five generators' literals first, then re-run with --update to
# re-mint the goldens (the gate runs before any write).
expected_version=20.0.33

ccusage_bin="${CCUSAGE_BIN:-}"
if [[ -z "$ccusage_bin" ]]; then
  if [[ -x "$collector_dir/node_modules/.bin/ccusage" ]]; then
    ccusage_bin="$collector_dir/node_modules/.bin/ccusage"
  elif command -v ccusage >/dev/null 2>&1; then
    ccusage_bin=$(command -v ccusage)
  else
    echo "check-deps: no ccusage binary found. Run 'pnpm install', or set CCUSAGE_BIN." >&2
    exit 1
  fi
fi

actual_version=$("$ccusage_bin" --version | awk '{print $2}')
if [[ "$actual_version" != "$expected_version" ]]; then
  echo "check-deps: ccusage version drift — the goldens were minted from $expected_version, $ccusage_bin is $actual_version." >&2
  echo "            Upgrade deliberately, then re-run with --update after reviewing the diff." >&2
  exit 1
fi

work_dir=$(mktemp -d)
cleanup() { rm -rf "$work_dir"; }
trap cleanup EXIT

# A fixed fixture, not the developer's own history: two models, two dates, and
# the cache buckets the normalizer reads. Timestamps are literal so the output
# is reproducible on any machine.
mkdir -p "$work_dir/claude/projects/proj-a"
cat > "$work_dir/claude/projects/proj-a/session-1.jsonl" <<'FIXTURE'
{"type":"assistant","timestamp":"2026-04-28T02:00:00.000Z","requestId":"req_1","message":{"id":"msg_1","model":"claude-sonnet-4-5","usage":{"input_tokens":1,"output_tokens":2,"cache_creation_input_tokens":3,"cache_read_input_tokens":4}}}
{"type":"assistant","timestamp":"2026-04-29T02:00:00.000Z","requestId":"req_2","message":{"id":"msg_2","model":"claude-opus-4-5","usage":{"input_tokens":10,"output_tokens":20,"cache_creation_input_tokens":0,"cache_read_input_tokens":40}}}
FIXTURE

# Key order is not part of the contract, so it is normalised away; the fixture
# keeps dates, ids and paths fixed, so nothing else is volatile.
canonicalize() {
  node -e '
    let input = ""
    process.stdin.on("data", (chunk) => { input += chunk })
    process.stdin.on("end", () => {
      const sortKeys = (value) => {
        if (Array.isArray(value)) return value.map(sortKeys)
        if (value && typeof value === "object") {
          return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]))
        }
        return value
      }
      process.stdout.write(JSON.stringify(sortKeys(JSON.parse(input)), null, 2) + "\n")
    })
  '
}

run_ccusage() {
  # CCUSAGE_BIN can point at any binary; strip the collector credentials before
  # exec, the same five keys the collector itself removes (AGENTS.md
  # "跨端协议不变量").
  CLAUDE_CONFIG_DIR="$work_dir/claude" env \
    -u TOKENBOARD_UPLOAD_TOKEN -u TOKENBOARD_PAIRING_CODE \
    -u TOKENBOARD_RELEASE_BASE_URL -u TOKENBOARD_REPO_URL \
    -u TOKENBOARD_ARCHIVE_URL \
    "$ccusage_bin" "$@" --config "$config_path" -z UTC -s 20260428 -u 20260429
}

status=0
mkdir -p "$golden_dir"
for report in daily session; do
  golden="$golden_dir/claude-$report.json"
  if [[ "$report" == "daily" ]]; then
    produced=$(run_ccusage claude daily --json --breakdown | canonicalize)
  else
    produced=$(run_ccusage claude session --json | canonicalize)
  fi

  if [[ $update -eq 1 ]]; then
    printf '%s\n' "$produced" > "$golden"
    echo "check-deps: wrote $golden"
    continue
  fi
  if [[ ! -f "$golden" ]]; then
    echo "check-deps: missing golden $golden — run with --update to mint it." >&2
    status=1
    continue
  fi
  if ! diff -u "$golden" <(printf '%s\n' "$produced") > "$work_dir/$report.diff"; then
    echo "check-deps: ccusage $report output drifted from $golden:" >&2
    cat "$work_dir/$report.diff" >&2
    status=1
  fi
done

if [[ $status -ne 0 ]]; then
  echo "check-deps: shape drift breaks the frozen golden contract — review it before updating the goldens." >&2
  exit 1
fi

if [[ $update -eq 0 ]]; then
  echo "check-deps: ccusage $actual_version output matches the goldens."
fi