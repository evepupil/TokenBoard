import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { credentialEnvKeys, scrubbedChildEnv } from './child-env.mjs'
import { runStep } from './upgrade-utils.mjs'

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

// The install chain runs `git clone` and `pnpm install --frozen-lockfile`, and
// the latter executes dependency lifecycle scripts — third-party code. A
// pairing code exported as an environment variable (a documented usage) must
// not be readable from that child.
test('install steps spawn children without the credential environment', () => {
  let seen
  const runtime = {
    platform: 'linux',
    log: () => {},
    spawn: (command, args, options) => {
      seen = { command, args, env: options.env }
      return { status: 0, stdout: '', stderr: '' }
    }
  }
  const previous = { ...process.env }
  process.env.TOKENBOARD_PAIRING_CODE = 'tb_pair_secret'
  try {
    runStep({ command: 'pnpm', args: ['install', '--frozen-lockfile'], options: { cwd: '/repo' } }, runtime)
  } finally {
    delete process.env.TOKENBOARD_PAIRING_CODE
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key]
    }
  }
  assert.equal(seen.command, 'pnpm')
  assert.ok(seen.env, 'the child must be given an explicit environment')
  assert.equal(seen.env.TOKENBOARD_PAIRING_CODE, undefined)
  assert.ok(seen.env.PATH, 'PATH and the rest of the environment must survive')
})
