import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { credentialEnvKeys, scrubbedChildEnv } from './child-env.mjs'

// The TypeScript collector's mirror is retired with the package (issue #59):
// this list is now the only JavaScript-side copy, and the Go client keeps its
// own synchronized list guarded by Go tests. Pin the exact names here so a
// silent removal or addition still fails a test.
test('the skill credential list is pinned and its retired mirror is gone', () => {
  assert.deepEqual(credentialEnvKeys, [
    'TOKENBOARD_UPLOAD_TOKEN',
    'TOKENBOARD_PAIRING_CODE',
    'TOKENBOARD_RELEASE_BASE_URL',
    'TOKENBOARD_REPO_URL',
    'TOKENBOARD_ARCHIVE_URL'
  ])
  assert.equal(
    existsSync(fileURLToPath(new URL('../../../packages/collector/src/child-env.ts', import.meta.url))),
    false
  )
})

test('scrubbedChildEnv drops credentials and leaves everything else alone', () => {
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/user',
    TOKENBOARD_UPLOAD_TOKEN: 'tb_upload_secret',
    TOKENBOARD_PAIRING_CODE: 'tb_pair_secret',
    TOKENBOARD_RELEASE_BASE_URL: 'https://user:token@feed.example',
    TOKENBOARD_REPO_URL: 'https://user:token@git.example/mirror.git',
    TOKENBOARD_ARCHIVE_URL: 'https://files.example/tokenboard.zip?token=tb_archive_secret'
  }
  const scrubbed = scrubbedChildEnv(env)
  assert.deepEqual(scrubbed, { PATH: '/usr/bin:/bin', HOME: '/home/user' })
  // The caller's object must survive: sync.mjs builds the collector env from
  // this same object and still needs the token.
  assert.equal(env.TOKENBOARD_UPLOAD_TOKEN, 'tb_upload_secret')
})

// Windows resolves environment names case-insensitively, so the OS still
// reads a token exported as `Tokenboard_Upload_Token` even though the
// canonical spelling never appears in the environment block. An exact-name
// delete would leave that spelling in a downloaded child.
test('scrubbedChildEnv matches credential names case-insensitively', () => {
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/user',
    Tokenboard_Upload_Token: 'tb_upload_secret',
    tokenboard_pairing_code: 'PAIR1',
    TOKENBOARD_release_base_url: 'https://user:token@feed.example',
    TokenBoard_Repo_Url: 'https://user:token@git.example/mirror.git'
  }
  assert.deepEqual(scrubbedChildEnv(env), { PATH: '/usr/bin:/bin', HOME: '/home/user' })
  // The original is untouched, same as the exact-case test above.
  assert.equal(env.Tokenboard_Upload_Token, 'tb_upload_secret')
})

// The update chain still spawns children: client-binary runs the release
// downloader, recovery probes and the swapped binary itself. Every one of
// those spawn sites builds its env through scrubbedChildEnv — a new spawn that
// forgets it would hand a downloaded process this device's upload token.
test('the client-binary spawn sites all scrub the credential environment', () => {
  const source = readFileSync(fileURLToPath(new URL('./client-binary.mjs', import.meta.url)), 'utf8')
  const spawnSites = source.match(/spawn\([^)]*$/gm) || []
  assert.ok(spawnSites.length > 0, 'client-binary.mjs should still spawn the installer children')
  const scrubbed = source.match(/env:\s*scrubbedChildEnv\(/g) || []
  assert.ok(scrubbed.length >= 4, `expected every spawn site to scrub, found ${scrubbed.length}`)
})
