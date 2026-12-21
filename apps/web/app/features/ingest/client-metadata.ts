// The client reports what it runs on with every upload, one header per fact. The values are
// advisory: they land in `device_installations` so the settings page can show the real
// installed version and runtime instead of only what pairing guessed, but a missing or
// malformed header never fails an upload — it just leaves the stored value alone.

export const clientMetadataHeaderNames = {
  version: 'x-tokenboard-client-version',
  platform: 'x-tokenboard-client-platform',
  arch: 'x-tokenboard-client-arch',
  clientType: 'x-tokenboard-client-type'
} as const

export type ClientMetadata = {
  clientVersion: string | null
  platform: string | null
  arch: string | null
  clientType: string | null
}

// Version spellings the client can send: release versions ("0.7.7"), the development build
// ("dev"), and a leading v is tolerated but stripped, so the stored value matches the bare
// form the UI displays. Only a v in front of a digit counts as the tag prefix: a hand-stamped
// value like "version-1.2" keeps its first letter. 64 chars leaves room for go-style build
// tags ("0.7.8-4-gabc1234-dirty") while still bounding what reaches the column.
const versionPattern = /^v?[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/
// Node/Go platform tokens: darwin, linux, win32, freebsd.
const platformPattern = /^[a-z0-9]{1,32}$/
// GOARCH tokens: arm64, amd64, 386, arm.
const archPattern = /^[a-z0-9_]{1,32}$/
const clientTypes = new Set(['binary', 'git'])

function readHeader(headers: Headers, name: string): string | null {
  const raw = headers.get(name)
  if (raw === null) return null
  const value = raw.trim()
  return value.length === 0 ? null : value
}

export function parseClientMetadata(headers: Headers): ClientMetadata {
  const version = readHeader(headers, clientMetadataHeaderNames.version)
  const platform = readHeader(headers, clientMetadataHeaderNames.platform)
  const arch = readHeader(headers, clientMetadataHeaderNames.arch)
  const clientType = readHeader(headers, clientMetadataHeaderNames.clientType)
  return {
    clientVersion: version !== null && versionPattern.test(version) ? version.replace(/^v(?=\d)/, '') : null,
    platform: platform !== null && platformPattern.test(platform) ? platform : null,
    arch: arch !== null && archPattern.test(arch) ? arch : null,
    clientType: clientType !== null && clientTypes.has(clientType) ? clientType : null
  }
}
