// The skill exports credentials into its own environment and then runs code it
// downloaded: `pnpm install` executes dependency lifecycle scripts, and `git`
// runs credential helpers and hooks. Neither needs this device's upload token
// or a pairing code, so neither is handed one. This mirrors
// `packages/collector/src/child-env.ts`, which guards the same boundary for
// the collector's `npx ccusage` child; the skill cannot import that package
// (it runs from a git checkout before any build), so the list is a hand-kept
// mirror and `child-env.test.mjs` parses the TypeScript declaration to catch
// drift.
export const credentialEnvKeys = [
  'TOKENBOARD_UPLOAD_TOKEN',
  'TOKENBOARD_PAIRING_CODE',
  'TOKENBOARD_RELEASE_BASE_URL',
  'TOKENBOARD_REPO_URL',
  'TOKENBOARD_ARCHIVE_URL'
]

// Windows environment names are case-insensitive: a credential exported as
// `Tokenboard_Upload_Token` still reads back through `process.env`, but an
// exact-name delete would leave that spelling in the child. Matching
// case-insensitively everywhere is deliberate — the five names are distinctive
// enough that an unrelated POSIX variable would not collide.
const credentialEnvKeySet = new Set(credentialEnvKeys.map((key) => key.toLowerCase()))

/**
 * Returns a copy of `env` with credential-bearing variables removed. Callers
 * must pass the result to a child process, never use it for their own lookups.
 */
export function scrubbedChildEnv(env = process.env) {
  const result = { ...env }
  for (const key of Object.keys(result)) {
    if (credentialEnvKeySet.has(key.toLowerCase())) delete result[key]
  }
  return result
}
