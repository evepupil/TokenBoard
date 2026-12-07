// The Node floor this project recommends, in one place: `engines.node` in
// package.json, the advisory warning shared by setup.mjs / sync.mjs /
// install-collector.mjs / upgrade.mjs, and the troubleshooting text in SKILL.md
// all have to agree, and a range that drifts between them is worse than no
// range at all.
//
// The floor is a security floor, not a functional one. `node:sqlite` needs
// 22.5 and `zstdDecompress` needs 22.15, so 22.18 was functional — but Node 22
// below 22.23.4 and Node 24 below 24.22.1 carry the Brotli out-of-bounds write
// (CVE-2026-111497) and the TLS hostname-verification bypasses, and the
// collector presents its upload token over TLS. Node 23 and 25 are odd-numbered
// and already end-of-life, so no release of either is a supported target;
// `^22.23.4 || ^24.22.1 || >=26.12.1` excludes them by construction. The floor
// warns rather than refuses: a machine pinned to an older Node keeps working
// (binary clients touch no Node-only APIs), and the warning carries the
// security rationale so operators can decide when to upgrade.
export const minimumNodeRange = '^22.23.4 || ^24.22.1 || >=26.12.1'

// [major, minor, patch] floors per supported line. Lines above the last entry
// inherit its floor: `>=26.12.1` covers 27 and everything after.
const lineFloors = [
  [22, 23, 4],
  [24, 22, 1],
  [26, 12, 1]
]

const nodeVersionPattern = /^v?(\d+)\.(\d+)\.(\d+)$/

export function isSupportedNodeVersion(version) {
  const match = typeof version === 'string' ? nodeVersionPattern.exec(version.trim()) : null
  if (!match) return false
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])]

  for (const floor of lineFloors) {
    if (parts[0] !== floor[0]) continue
    return compare(parts, floor) >= 0
  }

  const newest = lineFloors[lineFloors.length - 1]
  return parts[0] > newest[0] && compare(parts, newest) >= 0
}

// The message is shared so callers can mirror it into the scheduled log: on
// Windows, Task Scheduler discards a command's stderr, and the old refusal was
// only visible because it wrote itself into daily-sync.err.log.
export function unsupportedNodeVersionWarning(version, label = 'TokenBoard') {
  if (isSupportedNodeVersion(version)) return null
  return (
    `${label}: warning: this machine runs Node.js ${version || 'unknown'}, outside the supported range ${minimumNodeRange}. ` +
    'Older releases carry known TLS and decompression vulnerabilities, and sqlite/zstd-backed sources may fail to collect. ' +
    'Upgrade Node when you can (nvm install --lts, or the installer from nodejs.org); continuing anyway.\n'
  )
}

export function warnUnsupportedNodeVersion(version, options = {}) {
  const { label = 'TokenBoard', write = (text) => process.stderr.write(text) } = options
  const warning = unsupportedNodeVersionWarning(version, label)
  if (warning === null) return false
  write(warning)
  return true
}

function compare(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}
