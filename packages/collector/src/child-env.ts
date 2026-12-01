// ccusage runs as a child process, and on a machine with no bundled binary it is
// fetched and executed through the package runner (`npx`, `pnpm dlx`, `bunx`). A
// downloaded package must not be handed the upload token: that token authorizes
// writes as this device, so a compromised or merely careless third-party build
// could read it from its own environment and upload as the user.
//
// The collector never passes the token to a child for any other reason — ccusage
// prices usage from its own catalogue and has no use for it — so the fix is to
// strip credentials from the child environment rather than to add a new channel.
//
// `TOKENBOARD_PAIRING_CODE` is included for the same reason: it is a short-lived
// credential that redeems a device, and nothing ccusage does needs it.
//
// `TOKENBOARD_RELEASE_BASE_URL` can carry `user:token@host` — install-collector
// documents exactly that shape for a private feed — so it is stripped too.
// `TOKENBOARD_REPO_URL` is the same shape for a private checkout mirror, and a
// child that runs `npx ccusage` has no use for either. `TOKENBOARD_ARCHIVE_URL`
// can carry a signed-token query parameter for a private release archive, the
// same class of leak, so it is stripped as well.
export const credentialEnvKeys = [
  'TOKENBOARD_UPLOAD_TOKEN',
  'TOKENBOARD_PAIRING_CODE',
  'TOKENBOARD_RELEASE_BASE_URL',
  'TOKENBOARD_REPO_URL',
  'TOKENBOARD_ARCHIVE_URL'
] as const

// Windows environment names are case-insensitive: a credential exported as
// `Tokenboard_Upload_Token` still reads back through `process.env`, but an
// exact-name delete would leave that spelling in the child. Matching
// case-insensitively everywhere is deliberate — the five names are distinctive
// enough that an unrelated POSIX variable would not collide.
const credentialEnvKeySet: ReadonlySet<string> = new Set(credentialEnvKeys.map((key) => key.toLowerCase()))

/**
 * Returns a copy of `env` with credential-bearing variables removed.
 *
 * Callers must pass the result to a child process, never use it for their own
 * lookups: a provider that resolved its own configuration from this copy would
 * silently lose whatever the stripped keys carried.
 */
export function childProcessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env }
  for (const key of Object.keys(result)) {
    if (credentialEnvKeySet.has(key.toLowerCase())) delete result[key]
  }
  return result
}
