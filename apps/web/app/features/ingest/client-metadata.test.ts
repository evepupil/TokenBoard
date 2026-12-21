import { describe, expect, test } from 'vitest'
import { parseClientMetadata } from './client-metadata'

function headers(entries: Record<string, string>) {
  return new Headers(entries)
}

describe('parseClientMetadata', () => {
  test('reads the four client-reported headers', () => {
    expect(
      parseClientMetadata(
        headers({
          'x-tokenboard-client-version': '0.7.7',
          'x-tokenboard-client-platform': 'darwin',
          'x-tokenboard-client-arch': 'arm64',
          'x-tokenboard-client-type': 'binary'
        })
      )
    ).toEqual({ clientVersion: '0.7.7', platform: 'darwin', arch: 'arm64', clientType: 'binary' })
  })

  // The headers are advisory metadata written into a row that the settings page renders:
  // an upload must never fail over them, and a value that is not the expected shape is
  // dropped rather than stored.
  test('drops values that are not the expected shape', () => {
    expect(
      parseClientMetadata(
        headers({
          'x-tokenboard-client-version': 'not a version',
          'x-tokenboard-client-platform': 'Darwin',
          'x-tokenboard-client-arch': 'arm:64',
          'x-tokenboard-client-type': 'cargo'
        })
      )
    ).toEqual({ clientVersion: null, platform: null, arch: null, clientType: null })
  })

  test('bounds every value and treats empty or missing headers as absent', () => {
    expect(
      parseClientMetadata(
        headers({
          'x-tokenboard-client-version': 'a'.repeat(65),
          'x-tokenboard-client-platform': '   ',
          'x-tokenboard-client-arch': 'x'.repeat(33)
        })
      )
    ).toEqual({ clientVersion: null, platform: null, arch: null, clientType: null })
    // 64 is the version ceiling: build-tag spellings like 0.7.8-4-gabc1234-dirty fit.
    expect(parseClientMetadata(headers({ 'x-tokenboard-client-version': 'a'.repeat(64) }))).toEqual({
      clientVersion: 'a'.repeat(64),
      platform: null,
      arch: null,
      clientType: null
    })
    expect(parseClientMetadata(new Headers())).toEqual({
      clientVersion: null,
      platform: null,
      arch: null,
      clientType: null
    })
  })

  test('accepts the development and git spellings the client can send', () => {
    expect(
      parseClientMetadata(
        headers({
          'x-tokenboard-client-version': 'dev',
          'x-tokenboard-client-type': 'git'
        })
      )
    ).toEqual({ clientVersion: 'dev', platform: null, arch: null, clientType: 'git' })
  })

  // A leading v is tolerated but must not reach the row: the page renders the stored value
  // next to bare X.Y.Z versions from version.ts, so both spellings have to look the same.
  // Only a v in front of a digit is a tag prefix; a value like "version-1.2" keeps its v.
  test('strips a leading v from the version header', () => {
    expect(parseClientMetadata(headers({ 'x-tokenboard-client-version': 'v0.7.7' }))).toEqual({
      clientVersion: '0.7.7',
      platform: null,
      arch: null,
      clientType: null
    })
    expect(parseClientMetadata(headers({ 'x-tokenboard-client-version': 'version-1.2' }))).toEqual({
      clientVersion: 'version-1.2',
      platform: null,
      arch: null,
      clientType: null
    })
  })
})
