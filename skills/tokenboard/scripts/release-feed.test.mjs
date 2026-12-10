import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultReleaseRepo } from './client-binary.mjs'
import { parseArgs } from './config.mjs'
import { assertReleaseInputs, resolveReleaseFeed, resolveReleaseTag } from './release-feed.mjs'

// The feed a binary install records has to outlive the install: every later
// `self-update` resolves it from the config. `mergeConfig` preserves fields a patch
// does not mention, so an explicit switch back to the default must *clear* the stored
// override — recording nothing would silently keep resolving the old feed.

test('nothing explicit resolves the default and touches nothing', () => {
  assert.deepEqual(resolveReleaseFeed({ flags: {}, env: {}, saved: {} }), {
    repo: defaultReleaseRepo,
    baseUrl: undefined,
    patch: {},
    remove: []
  })
})

test('nothing explicit keeps a recorded override', () => {
  assert.deepEqual(
    resolveReleaseFeed({
      flags: {},
      env: {},
      saved: { releaseRepo: 'other/TokenBoard', releaseBaseUrl: 'https://github.example' }
    }),
    {
      repo: 'other/TokenBoard',
      baseUrl: 'https://github.example',
      patch: {},
      remove: []
    }
  )
})

test('an explicit custom feed is resolved and recorded', () => {
  assert.deepEqual(
    resolveReleaseFeed({
      flags: { 'release-repo': 'other/TokenBoard', 'release-base-url': 'https://github.example' },
      env: {},
      saved: {}
    }),
    {
      repo: 'other/TokenBoard',
      baseUrl: 'https://github.example',
      patch: { releaseRepo: 'other/TokenBoard', releaseBaseUrl: 'https://github.example' },
      remove: []
    }
  )
})

// Switching back: the default repository must be usable *and* the override removed,
// or the next self-update resolves the previous mirror again.
test('an explicit default repository switches back and clears the override', () => {
  assert.deepEqual(
    resolveReleaseFeed({
      flags: { 'release-repo': defaultReleaseRepo },
      env: {},
      saved: { releaseRepo: 'other/TokenBoard' }
    }),
    {
      repo: defaultReleaseRepo,
      baseUrl: undefined,
      patch: {},
      remove: ['releaseRepo']
    }
  )
})

test('an explicit empty base URL clears the recorded override', () => {
  assert.deepEqual(
    resolveReleaseFeed({
      flags: { 'release-base-url': '' },
      env: {},
      saved: { releaseRepo: 'other/TokenBoard', releaseBaseUrl: 'https://github.example' }
    }),
    {
      repo: 'other/TokenBoard',
      baseUrl: undefined,
      patch: {},
      remove: ['releaseBaseUrl']
    }
  )
})

// The CLI spelling for a clear is the inline empty value: a two-token
// `--release-base-url ''` parses as a bare flag (the empty next token is falsy), which is
// a usage error, and a bare flag must never silently mean "clear".
test('the inline --release-base-url= spelling reaches the clear path through parseArgs', () => {
  const flags = parseArgs(['--release-base-url='])
  assert.deepEqual(flags, { 'release-base-url': '' })
  const feed = resolveReleaseFeed({ flags, env: {}, saved: { releaseBaseUrl: 'https://github.example' } })
  assert.equal(feed.baseUrl, undefined)
  assert.deepEqual(feed.remove, ['releaseBaseUrl'])
})

// A bare flag is rejected rather than treated as a clear, whichever way it was spelled.
test('the two-token empty spelling is a usage error, not a clear', () => {
  const flags = parseArgs(['--release-base-url', ''])
  assert.deepEqual(flags, { 'release-base-url': true })
  assert.throws(() => resolveReleaseFeed({ flags, env: {}, saved: {} }), /requires a value/)
})

test('environment values count as explicit and are recorded', () => {
  assert.deepEqual(
    resolveReleaseFeed({
      flags: {},
      env: { TOKENBOARD_RELEASE_REPO: 'other/TokenBoard', TOKENBOARD_RELEASE_BASE_URL: 'https://github.example' },
      saved: {}
    }),
    {
      repo: 'other/TokenBoard',
      baseUrl: 'https://github.example',
      patch: { releaseRepo: 'other/TokenBoard', releaseBaseUrl: 'https://github.example' },
      remove: []
    }
  )
})

test('a flag wins over the environment', () => {
  const feed = resolveReleaseFeed({
    flags: { 'release-repo': 'flag/TokenBoard' },
    env: { TOKENBOARD_RELEASE_REPO: 'env/TokenBoard' },
    saved: {}
  })
  assert.equal(feed.repo, 'flag/TokenBoard')
  assert.deepEqual(feed.patch, { releaseRepo: 'flag/TokenBoard' })
})

// A bare `--release-repo` with no value parses as `true`; treating that as "clear"
// would let a typo reset a custom mirror silently.
test('a valueless flag is a usage error, not a silent clear', () => {
  assert.throws(() => resolveReleaseFeed({ flags: { 'release-repo': true }, env: {}, saved: {} }), /requires a value/)
  assert.throws(
    () => resolveReleaseFeed({ flags: { 'release-base-url': true }, env: {}, saved: {} }),
    /requires a value/
  )
})

// A whitespace-only value trims to empty, which would read as "clear" — the same silent
// reset a bare flag would cause. Only the exact empty string expresses a clear.
test('a whitespace-only feed value is a usage error, not a clear', () => {
  assert.throws(() => resolveReleaseFeed({ flags: { 'release-repo': '  ' }, env: {}, saved: {} }), /value is blank/)
  assert.throws(() => resolveReleaseFeed({ flags: { 'release-base-url': '\t' }, env: {}, saved: {} }), /value is blank/)
})

// The tag is never recorded, so the only choices are "this tag" and "the latest release".
// An explicit empty value means latest; a bare flag or whitespace is a usage error
// instead of silently installing the latest release.
test('release tags: explicit values pass, empty means latest, bare is an error', () => {
  assert.equal(resolveReleaseTag({ flags: {}, env: {} }), undefined)
  assert.equal(resolveReleaseTag({ flags: { 'release-tag': 'v1.2.3' }, env: {} }), 'v1.2.3')
  assert.equal(resolveReleaseTag({ flags: { 'release-tag': '' }, env: {} }), undefined)
  assert.equal(resolveReleaseTag({ flags: {}, env: { TOKENBOARD_RELEASE_TAG: 'v2.0.0' } }), 'v2.0.0')
  assert.throws(() => resolveReleaseTag({ flags: { 'release-tag': true }, env: {} }), /requires a value/)
  assert.throws(() => resolveReleaseTag({ flags: { 'release-tag': ' ' }, env: {} }), /value is blank/)
})

// The pre-flight exists because setup pairs a device before it installs, and pairing
// consumes the pairing code. A malformed or client-mismatched feed flag has to be
// refused before that point, so the retry does not start from an already-used code.

test('pre-flight refuses release flags on a git client', () => {
  assert.throws(
    () => assertReleaseInputs({ flags: { 'release-tag': 'v1.0.0' }, clientType: 'git', env: {} }),
    /only to the binary client: --release-tag.*--client binary/
  )
})

test('pre-flight refuses a malformed feed value even for a binary client', () => {
  assert.throws(
    () => assertReleaseInputs({ flags: { 'release-tag': true }, clientType: 'binary', env: {} }),
    /--release-tag requires a value/
  )
  assert.throws(
    () => assertReleaseInputs({ flags: { 'release-base-url': '   ' }, clientType: 'binary', env: {} }),
    /--release-base-url value is blank/
  )
})

test('pre-flight accepts a clean binary install and an untouched git install', () => {
  assert.equal(
    assertReleaseInputs({
      flags: { 'release-repo': 'mirror/TokenBoard', 'release-tag': 'v1.0.0' },
      clientType: 'binary',
      env: {}
    }),
    undefined
  )
  assert.equal(assertReleaseInputs({ flags: {}, clientType: 'git', env: {} }), undefined)
})

test('pre-flight leaves release environment alone for a git client', () => {
  // A git install never resolves a feed. A stray or even malformed release env var
  // must not turn an otherwise valid git install into a refusal.
  assert.equal(assertReleaseInputs({ flags: {}, clientType: 'git', env: { TOKENBOARD_RELEASE_REPO: '  ' } }), undefined)
})

test('pre-flight validates release environment for a binary client', () => {
  assert.throws(
    () => assertReleaseInputs({ flags: {}, clientType: 'binary', env: { TOKENBOARD_RELEASE_REPO: '  ' } }),
    /--release-repo value is blank/
  )
})

// A base URL that parses is what the installer builds download links from; a typo would
// otherwise surface only after setup paired (spending the one-time code) and wrote the
// profile. Both spellings -- flag and environment -- are refused at input time.
test('an unparseable release base URL is a usage error, not a late download failure', () => {
  assert.throws(
    () => resolveReleaseFeed({ flags: { 'release-base-url': 'not-a-url' }, env: {}, saved: {} }),
    /--release-base-url is not a valid URL/
  )
  assert.throws(
    () => resolveReleaseFeed({ flags: {}, env: { TOKENBOARD_RELEASE_BASE_URL: 'not-a-url' }, saved: {} }),
    /--release-base-url is not a valid URL/
  )
  assert.throws(
    () => resolveReleaseFeed({ flags: { 'release-base-url': 'ftp://mirror.example' }, env: {}, saved: {} }),
    /must use http or https/
  )
  assert.throws(
    () => assertReleaseInputs({ flags: {}, clientType: 'binary', env: { TOKENBOARD_RELEASE_BASE_URL: 'not-a-url' } }),
    /--release-base-url is not a valid URL/
  )
})

test('an invalid base URL is reported without echoing the value', () => {
  // Schemes that are not `scheme://` (a dropped colon, say) slip past the shared
  // redactor's userinfo rule, so the message carries no part of the value at all.
  for (const value of ['https://user:s3cr3t@', 'https//user:s3cr3t@mirror.example/prefix']) {
    try {
      resolveReleaseFeed({ flags: { 'release-base-url': value }, env: {}, saved: {} })
    } catch (error) {
      assert.equal(error.message, '--release-base-url is not a valid URL')
      continue
    }
    assert.fail(`expected a usage error for ${value}`)
  }
})

test('the scheme error does not echo the parsed scheme', () => {
  // `glpat-<token>:@host` parses the token as the scheme; the message must not repeat it.
  assert.throws(
    () =>
      resolveReleaseFeed({ flags: { 'release-base-url': 'glpat-AbCd1234EfGh:@mirror.example' }, env: {}, saved: {} }),
    (error) => error.message === '--release-base-url must use http or https'
  )
})

test('refuses a remote plain-http feed at preflight, before pairing', () => {
  assert.throws(
    () =>
      assertReleaseInputs({
        flags: { 'release-base-url': 'http://mirror.example.com/releases' },
        clientType: 'binary',
        env: {}
      }),
    /plain http is allowed only for a loopback host/
  )
  // Loopback mirrors stay legal, exactly as the install-time assert allows.
  assertReleaseInputs({
    flags: { 'release-base-url': 'http://127.0.0.1:8787/releases' },
    clientType: 'binary',
    env: {}
  })
})
