// The skill spawns system tools that unpack a release archive (`tar`, `unzip`),
// the installed TokenBoard binary itself (version probes and self-update), and
// platform utilities (`launchctl`/`schtasks`/`systemctl`, `osascript`/PowerShell,
// and the launcher's node child). None needs this device's upload token or a
// pairing code, so none is handed one. The Go client scrubs the same names for
// its own child processes; the TypeScript collector's mirror was retired with
// the package (issue #59), so this list is the only JavaScript-side copy.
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
