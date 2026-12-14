import assert from 'node:assert/strict'
import test from 'node:test'
import { redactUrlCredentials } from './redact-credentials.mjs'

// redactUrlCredentials scrubs credentials from every log/error sink the skill
// writes to (scheduled logs, terminal output, upgrade steps). These cases
// cover the shapes a URL, header or bare token can take.

test('redaction covers signed-token query parameters as well as URL userinfo', () => {
  assert.equal(
    redactUrlCredentials('https://example.invalid/repo?token=ci-token&page=2'),
    'https://example.invalid/repo?token=<redacted>&page=2'
  )
  assert.equal(redactUrlCredentials('https://ci-user:ci-token@example.invalid/repo'), 'https://example.invalid/repo')
  assert.equal(redactUrlCredentials('https://example.invalid/repo'), 'https://example.invalid/repo')
})

test('redaction covers the parameter names signed and artifact URLs actually use', () => {
  for (const name of ['private_token', 'job_token', 'api_key', 'X-Amz-Signature', 'X-Amz-Credential', 'password']) {
    assert.equal(
      redactUrlCredentials(`https://example.invalid/dl?${name}=s3cret&next=1`),
      `https://example.invalid/dl?${name}=<redacted>&next=1`
    )
  }
  // An `@` inside the query is not the userinfo delimiter — it must not swallow the host.
  assert.equal(redactUrlCredentials('https://example.invalid/a?b=c@d'), 'https://example.invalid/a?b=c@d')
  // Params that merely end in these letters without a segment boundary are left alone.
  assert.equal(redactUrlCredentials('https://example.invalid/a?monkey=1'), 'https://example.invalid/a?monkey=1')
  assert.equal(redactUrlCredentials('https://example.invalid/a?keyboard=1'), 'https://example.invalid/a?keyboard=1')
})

test('redaction covers bearer headers, bare upload tokens, webhook URLs and fragments', () => {
  assert.equal(
    redactUrlCredentials('Authorization: Bearer tb_upload_sample-token_zzz'),
    'Authorization: Bearer <redacted>'
  )
  assert.equal(redactUrlCredentials('token=tb_upload_sample-token_zzz'), 'token=tb_upload_<redacted>')
  assert.equal(redactUrlCredentials('tb_install_sample-token_zzz'), 'tb_install_<redacted>')
  assert.equal(redactUrlCredentials('?webhook_url=https://hooks.invalid/sample-token_zzz'), '?webhook_url=<redacted>')
  assert.equal(redactUrlCredentials('#access_token=sample-token_zzz'), '#access_token=<redacted>')
  // A fragment lead-in must not swallow the host the way the userinfo rule would.
  assert.equal(
    redactUrlCredentials('https://example.invalid/a#token=sample-token_zzz'),
    'https://example.invalid/a#token=<redacted>'
  )
})

test('redaction covers the base64url upload-token charset and case-insensitive auth schemes', () => {
  // Real tokens are base64url, so `-` and `_` appear in the body. The old charset stopped at
  // both: a `_` blocked the trailing `\b`, and a `-` ended the match early, leaving the suffix
  // in the log. Both must now redact the whole token.
  assert.equal(redactUrlCredentials('tb_upload_sample_token_zzz'), 'tb_upload_<redacted>')
  assert.equal(redactUrlCredentials('tb_upload_sample-token_zzz'), 'tb_upload_<redacted>')
  assert.equal(redactUrlCredentials('tb_install_sample-token_zzz'), 'tb_install_<redacted>')
  // Pairing codes share the `tb_` prefix family and are single-use secrets; a sink that echoes
  // one (a failed pair request, a diagnostic) must redact it too.
  assert.equal(
    redactUrlCredentials('pairing failed for tb_pair_sample-token_zzz'),
    'pairing failed for tb_pair_<redacted>'
  )
  // A leading word boundary is still required, so a substring is not mistaken for a token.
  assert.equal(redactUrlCredentials('notb_upload_SECRET'), 'notb_upload_SECRET')
  // HTTP auth schemes are case-insensitive and `Basic` carries the same secret.
  assert.equal(redactUrlCredentials('authorization: bearer ci-token'), 'authorization: bearer <redacted>')
  assert.equal(redactUrlCredentials('Authorization: BASIC ci-token'), 'Authorization: BASIC <redacted>')
  assert.equal(redactUrlCredentials('AUTHORIZATION: BEARER ci-token'), 'AUTHORIZATION: BEARER <redacted>')
  // `monkey`/`keyboard`-style false positives stay clear of the auth rule too.
  assert.equal(redactUrlCredentials('bearerish'), 'bearerish')
})

test('redaction covers a webhook secret carried as a URL path segment', () => {
  // Discord-style webhooks put the secret in the path, which none of the query/userinfo rules
  // reach. The host and the `/webhooks/` prefix stay; the id and secret go.
  assert.equal(
    redactUrlCredentials('https://discord.com/api/webhooks/123456789/AbCd-Ef_ghIjKl'),
    'https://discord.com/api/webhooks/<redacted>'
  )
  assert.equal(
    redactUrlCredentials('https://hooks.slack.com/api/webhooks/T00/B00/sample-token_zzz'),
    'https://hooks.slack.com/api/webhooks/<redacted>'
  )
  // A bare `/api/webhooks/` with nothing after it is not a secret and stays readable.
  assert.equal(redactUrlCredentials('see /api/webhooks/ for details'), 'see /api/webhooks/ for details')
  // Inside a structured line the value must stop at the delimiter, or redaction eats the closing
  // quote and the next key. The secret itself is still covered.
  assert.equal(
    redactUrlCredentials('{"url":"https://discord.com/api/webhooks/1/2","name":"x"}'),
    '{"url":"https://discord.com/api/webhooks/<redacted>","name":"x"}'
  )
})

// Cleanup after a completed swap must not fail the operation: with bestEffort
// a held file logs and continues, without it the error still fails the step.
