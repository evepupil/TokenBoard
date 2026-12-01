import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { clientVersion, serverVersion } from './version'

// Both numbers are shown to users and served over HTTP, so a typo ("0.1", "v0.1.0",
// "0.1.0-rc1") silently ships a broken identity. Pin the shape here rather than relying on
// the footer test, which only checks that whatever is in the constant appears on screen.
describe('version constants', () => {
  test.each([
    ['serverVersion', serverVersion],
    ['clientVersion', clientVersion]
  ])('%s is a bare semantic version', (_, value) => {
    expect(value).toMatch(/^\d+\.\d+\.\d+$/)
  })

  // The README badges are the other public surfaces that name these versions,
  // and they cannot import these constants. Pin each pair together so a bump
  // that forgets its badge — or a hand-edited badge that forgets the constant —
  // fails here instead of shipping two different answers.
  test('the README client badge matches clientVersion', () => {
    const readme = readFileSync(fileURLToPath(new URL('../../../../README.md', import.meta.url)), 'utf8')
    expect(readme).toContain(`badge/Client-v${clientVersion}-`)
  })

  test('the README server badge matches serverVersion', () => {
    const readme = readFileSync(fileURLToPath(new URL('../../../../README.md', import.meta.url)), 'utf8')
    expect(readme).toContain(`badge/Server-v${serverVersion}-`)
  })
})
