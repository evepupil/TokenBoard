import assert from 'node:assert/strict'
import test from 'node:test'
import { describeGitClientSource, tsCollectorRetiredError } from './ts-retirement.mjs'

test('the retirement error names the surface, the shape and the full recovery', () => {
  const error = tsCollectorRetiredError({ surface: 'sync', detail: 'the recorded clientType: "git"' })
  assert.match(error.message, /retired in v0\.6\.0 \(issue #59\)/)
  assert.match(error.message, /sync refuses to continue: the recorded clientType: "git"/)
  assert.match(error.message, /upgrade\.mjs --to-binary/)
  assert.match(error.message, /perSource ts\/git entries/)
  assert.match(error.message, /--release-repo\/--release-base-url/)
  assert.match(error.message, /ts-collector-final \(v0\.5\.0\)/)
})

test('describeGitClientSource follows the resolvers precedence', () => {
  assert.equal(describeGitClientSource({ flags: { client: 'git' } }), 'the --client git flag')
  // The flag outranks every recorded or ambient value, matching readClientType.
  assert.equal(
    describeGitClientSource({
      flags: { client: 'git' },
      env: { TOKENBOARD_CLIENT: 'git' },
      config: { clientType: 'git' }
    }),
    'the --client git flag'
  )
  assert.equal(describeGitClientSource({ env: { TOKENBOARD_CLIENT: 'git' }, flags: {} }), 'TOKENBOARD_CLIENT=git')
  assert.equal(describeGitClientSource({ config: { clientType: 'git' } }), 'the recorded clientType: "git"')
  // A recorded clientType outranks the pinned-source fact, matching
  // resolveSetupClientType — the shape every old fork install carries once it
  // has been recorded.
  assert.equal(
    describeGitClientSource({ config: { clientType: 'git' }, pinned: true }),
    'the recorded clientType: "git"'
  )
  assert.match(describeGitClientSource({ config: {}, pinned: true }), /pinned checkout source/)
  // A source-specific detail names only that source; a map-only description
  // lists every entry still on the checkout.
  assert.equal(
    describeGitClientSource({ config: { perSource: { codex: 'ts' } }, source: 'codex' }),
    'the perSource entries still on ts/git (codex)'
  )
  assert.equal(
    describeGitClientSource({ config: { perSource: { codex: 'ts', pi: 'git' } } }),
    'the perSource entries still on ts/git (codex, pi)'
  )
  assert.equal(describeGitClientSource({ config: {} }), 'a legacy checkout install with no recorded clientType')
})
