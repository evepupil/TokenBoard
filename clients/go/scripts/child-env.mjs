// The credential variables the collector must never hand to a child process
// (AGENTS.md "跨端协议不变量"). The same five keys are stripped by
// packages/collector/src/child-env.ts, clients/go/internal/ccusage/credentials.go
// and skills/tokenboard/scripts/child-env.mjs; the generators here exec
// third-party binaries (ccusage, and through CCUSAGE_BIN anything a maintainer
// points at), so they need the same scrub.
export const SCRUBBED_ENV_KEYS = [
  'TOKENBOARD_UPLOAD_TOKEN',
  'TOKENBOARD_PAIRING_CODE',
  'TOKENBOARD_RELEASE_BASE_URL',
  'TOKENBOARD_REPO_URL',
  'TOKENBOARD_ARCHIVE_URL'
]

// Windows environment names are case-insensitive: a credential exported as
// `Tokenboard_Upload_Token` still reads back through `process.env`, but an
// exact-name delete would leave that spelling in the child. Matching
// case-insensitively everywhere is what the two runtime mirrors
// (packages/collector/src/child-env.ts and skills/tokenboard/scripts/child-env.mjs)
// already do.
const SCRUBBED_ENV_KEY_SET = new Set(SCRUBBED_ENV_KEYS.map((key) => key.toLowerCase()))

/** A copy of `env` with the credential keys removed. */
export function scrubbedEnv(env = process.env) {
  const copy = { ...env }
  for (const key of Object.keys(copy)) {
    if (SCRUBBED_ENV_KEY_SET.has(key.toLowerCase())) delete copy[key]
  }
  return copy
}
