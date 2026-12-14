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

  // SKILL.md advertises the newest release to skill users and CHANGELOG.md is the
  // release's user-facing record; both move in the same release-cut commit as this
  // constant (AGENTS.md 发版顺序). That commit always touches version.ts, which is
  // what makes web.yml run this file as the pre-tag guard for all three surfaces.
  test('the SKILL.md latest release line matches clientVersion', () => {
    const skill = readFileSync(
      fileURLToPath(new URL('../../../../skills/tokenboard/SKILL.md', import.meta.url)),
      'utf8'
    )
    // Same anchor as the tag gate's `> v<version> ` grep: a looser match here
    // would pass pre-tag and only fail once the tag is being cut.
    expect(skill).toContain(`> v${clientVersion} (`)
  })

  // docs/specs/README.md's status line is deliberately not pinned here: it
  // changes only when a release changes a spec's status, not on every cut
  // (AGENTS.md 发版顺序).
  test('the CHANGELOG has a section for clientVersion', () => {
    const changelog = readFileSync(fileURLToPath(new URL('../../../../CHANGELOG.md', import.meta.url)), 'utf8')
    expect(changelog).toContain(`## [${clientVersion}]`)
  })
})
