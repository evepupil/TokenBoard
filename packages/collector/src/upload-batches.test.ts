import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import {
  maxIsolationRounds,
  maxServerNamedRejects,
  readUploadWithheld,
  snapshotBatchSize,
  uploadSnapshots
} from './upload'
import { unchangedSnapshot } from './upload-test-helpers'

// The server rejects an array larger than 500 outright, and its array-level detail
// carries no row index — every client parser would find zero nameable rejects and the
// batch would fail forever. The width must stay under the cap.
describe('snapshotBatchSize', () => {
  test('stays under the server ingest cap', () => {
    const serverMaxIngestSnapshotBatchSize = 500
    expect(snapshotBatchSize).toBeLessThanOrEqual(serverMaxIngestSnapshotBatchSize)
  })

  // Pin the isolation capacity formula with literals: the budget must drain one full
  // batch of server-named rows (the width-30 property C3 must not lose). Reading the
  // constants back would only prove the source is self-consistent, not that the
  // derivation still holds if either constant drifts.
  test('isolation rounds cover a full batch of named rejects', () => {
    expect(maxServerNamedRejects).toBe(32)
    expect(maxIsolationRounds).toBe(Math.ceil(200 / 32))
    expect(maxIsolationRounds * maxServerNamedRejects).toBeGreaterThanOrEqual(snapshotBatchSize)
  })

  // maxServerNamedRejects mirrors the server's maxIngestErrorDetails (the same mirror
  // pattern as usage-sources.test.mjs): if the server lowers its per-response cap, the
  // client's round budget silently stops covering a full batch. The deploy order also
  // matters — the server-side per-row cap (ingest error-details, commit 1dee835) must
  // not lag behind clients that assume it.
  test('server-named-rejects constant matches the ingest cap', () => {
    const serverSource = readFileSync(
      new URL('../../../apps/web/app/features/ingest/error-details.ts', import.meta.url),
      'utf8'
    )
    const declared = /export const maxIngestErrorDetails = (\d+)/.exec(serverSource)
    expect(declared).not.toBeNull()
    expect(Number(declared![1])).toBe(maxServerNamedRejects)
  })

  // C2 outcomes mirror: the client treats exactly the statuses the server declares as
  // already-present (`same`, `protected`) and withholds the rest. If the server renames
  // or repurposes one of these, an unchanged row could be withheld forever (safe) or a
  // not-written row acknowledged (data loss) — so the set is pinned against the server
  // source, like the cap above. The Go client mirrors this test in
  // clients/go/internal/upload/outcomes_test.go.
  test('delivered outcome statuses mirror the server classifier', () => {
    const serverSource = readFileSync(
      new URL('../../../apps/web/app/features/ingest/repository/outcomes.ts', import.meta.url),
      'utf8'
    )
    const declared = /export type IngestRowStatus = (.+)/.exec(serverSource)
    expect(declared).not.toBeNull()
    // `[^']+`, not `[a-z]+`: a status that starts with a digit or contains `_`/`-`
    // must still count, or a fifth status could slip past this mirror unnoticed.
    const statuses = [...declared![1]!.matchAll(/'([^']+)'/g)].map((match) => match[1])
    expect(statuses.sort()).toEqual(['protected', 'same', 'stale', 'unknown'])
  })
})

describe('uploadSnapshots batches', () => {
  test('splits large uploads into C3-sized batches of 200', async () => {
    const snapshots = largeSnapshotSet()
    const requests: Array<{ url: string; body: unknown }> = []
    const result = await uploadSnapshots(
      {
        endpoint: 'https://tokenboard.example.com/api/v1/ingest',
        uploadToken: 'test-upload-token',
        timezone: 'Asia/Shanghai'
      },
      snapshots,
      createBatchFetch(requests)
    )

    expect(result).toEqual({ upserted: 501, skipped: 0 })
    // 501 snapshots → 200 + 200 + 101, each batch preceded by its /check: 6 requests.
    // (The keep-alive empty ingest only fires when nothing needed uploading, which the
    // always-stale stub below prevents.)
    expect(requests).toHaveLength(6)
    for (let index = 0; index < requests.length; index += 2) {
      const offset = (index / 2) * 200
      const batch = snapshots.slice(offset, offset + 200)
      expect(requests[index]).toEqual(checkRequest(batch))
      expect(requests[index + 1]).toEqual(uploadRequest(batch))
    }
  })
})

function largeSnapshotSet() {
  return Array.from({ length: 501 }, (_, index) => ({
    ...unchangedSnapshot,
    model: `gpt-5-${index}`,
    totalTokens: unchangedSnapshot.totalTokens + index
  }))
}

function createBatchFetch(requests: Array<{ url: string; body: unknown }>) {
  return async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : null
    requests.push({ url, body })
    return {
      ok: true,
      async json() {
        return {
          existing: [],
          upserted: body?.snapshots?.length ?? 0
        }
      }
    } as Response
  }
}

function checkRequest(snapshots: (typeof unchangedSnapshot)[]) {
  return {
    url: 'https://tokenboard.example.com/api/v1/ingest/check',
    body: {
      keys: snapshots.map((snapshot) => ({
        source: snapshot.source,
        usageDate: snapshot.usageDate,
        model: snapshot.model
      }))
    }
  }
}

function uploadRequest(snapshots: (typeof unchangedSnapshot)[]) {
  return {
    url: 'https://tokenboard.example.com/api/v1/ingest',
    body: { snapshots }
  }
}

// `/check` is a pre-filter: with the server reporting per-row outcomes, the client can
// post every row and learn from the ingest response instead. The switch is opt-in; the
// default path above is untouched.
describe('skipSnapshotCheck', () => {
  const config = { endpoint: 'https://tokenboard.example.com/api/v1/ingest', uploadToken: 't', timezone: 'UTC' }

  function jsonResponse(payload: unknown): Response {
    return {
      ok: true,
      async json() {
        return payload
      }
    } as Response
  }

  function sameCounts(received: number) {
    return { received, written: 0, same: received, protected: 0, stale: 0, unknown: 0 }
  }

  test('posts every row directly and reports same as skipped', async () => {
    const snapshots = largeSnapshotSet().slice(0, 2)
    const urls: string[] = []
    const fetch = async (url: string, init: RequestInit) => {
      urls.push(url)
      const body = JSON.parse(String(init.body))
      return jsonResponse({
        upserted: 0,
        outcomes: body.snapshots.map((_: unknown, index: number) => ({ index, status: 'same' })),
        counts: sameCounts(body.snapshots.length)
      })
    }

    const result = await uploadSnapshots(config, snapshots, fetch, { skipSnapshotCheck: true })

    // No /check request at all: every batch goes straight to ingest.
    expect(urls).toEqual(['https://tokenboard.example.com/api/v1/ingest'])
    expect(result).toEqual({ upserted: 0, skipped: 2 })
  })

  test('withholds rows the server did not write and did not explain as present', async () => {
    const snapshots = largeSnapshotSet().slice(0, 1)
    const fetch = async () =>
      jsonResponse({
        upserted: 0,
        outcomes: [{ index: 0, status: 'stale' }],
        counts: { received: 1, written: 0, same: 0, protected: 0, stale: 1, unknown: 0 }
      })

    const result = await uploadSnapshots(config, snapshots, fetch, { skipSnapshotCheck: true })
    expect(result).toEqual({ upserted: 0, skipped: 0 })
    // The row reached the server but was not written and not explained as already present:
    // it must stay withheld (pending), exactly as in the /check path.
    expect(readUploadWithheld(result)).toHaveLength(1)
  })

  test('rejects counts that contradict the posted batch or the outcome fields', async () => {
    const snapshots = largeSnapshotSet().slice(0, 1)
    const cases = [
      // received does not match the batch
      { counts: sameCounts(2) },
      // written disagrees with `upserted`
      { counts: { ...sameCounts(1), written: 1, same: 0 }, upserted: 0 },
      // the tallies sum short of `received`, and the shortfall is not explained by the
      // outcomes: caught as a disagreement with the row-level tallies
      { counts: { received: 1, written: 0, same: 0, protected: 0, stale: 0, unknown: 0 } }
    ]
    for (const { counts, upserted = 0 } of cases) {
      const fetch = async () => jsonResponse({ upserted, outcomes: [{ index: 0, status: 'same' }], counts })
      await expect(uploadSnapshots(config, snapshots, fetch, { skipSnapshotCheck: true })).rejects.toThrow(
        /invalid response/
      )
    }
  })

  test('accepts a status this client does not know when the outcomes name the row', async () => {
    // Forward compatibility: a newer server may classify rows with a status this client
    // has never heard of. The counts then sum short of `received`, but `outcomes` still
    // names every row, so the unknown row is withheld (pending) instead of acked — and
    // the response as a whole must not be rejected, or every sync against that server
    // would fail until the client ships an update.
    const snapshots = largeSnapshotSet().slice(0, 1)
    const fetch = async () =>
      jsonResponse({
        upserted: 0,
        outcomes: [{ index: 0, status: 'duplicate' }],
        counts: { received: 1, written: 0, same: 0, protected: 0, stale: 0, unknown: 0, duplicate: 1 }
      })

    const result = await uploadSnapshots(config, snapshots, fetch, { skipSnapshotCheck: true })
    expect(result).toEqual({ upserted: 0, skipped: 0 })
    const withheld = readUploadWithheld(result)
    expect(withheld).toHaveLength(1)
    expect(withheld?.[0]?.status).toBe('duplicate')
  })

  test('rejects a tally that disagrees with the row-level outcomes', async () => {
    // Self-consistent totals, but the row is reported stale while the counts call it
    // same: accepting both would withhold the row and count it as skipped at once.
    const snapshots = largeSnapshotSet().slice(0, 1)
    const fetch = async () =>
      jsonResponse({
        upserted: 0,
        outcomes: [{ index: 0, status: 'stale' }],
        counts: { received: 1, written: 0, same: 1, protected: 0, stale: 0, unknown: 0 }
      })
    await expect(uploadSnapshots(config, snapshots, fetch, { skipSnapshotCheck: true })).rejects.toThrow(
      /invalid response/
    )
  })

  test('a counts-only response is held to the same agreement as one with outcomes', async () => {
    const snapshots = largeSnapshotSet().slice(0, 1)
    const bad = async () => jsonResponse({ upserted: 0, counts: sameCounts(2) })
    await expect(uploadSnapshots(config, snapshots, bad, { skipSnapshotCheck: true })).rejects.toThrow(
      /invalid response/
    )
    // A bare shortfall (no stale/unknown tally explaining it) and a status this
    // client does not know are both refused here: without outcomes no row can be
    // named, so the strict sum identity is what keeps an unaccounted tally from
    // being acked — unlike the outcomes branch, where such rows are named and
    // withheld. These two cases turn red if this branch ever relaxes to an
    // over-count check like the outcomes branch did.
    for (const counts of [
      { received: 1, written: 0, same: 0, protected: 0, stale: 0, unknown: 0 },
      { received: 1, written: 0, same: 0, protected: 0, stale: 0, unknown: 0, duplicate: 1 }
    ]) {
      const short = async () => jsonResponse({ upserted: 0, counts })
      await expect(uploadSnapshots(config, snapshots, short, { skipSnapshotCheck: true })).rejects.toThrow(
        /invalid response/
      )
    }
    const good = async () => jsonResponse({ upserted: 0, counts: sameCounts(1) })
    const result = await uploadSnapshots(config, snapshots, good, { skipSnapshotCheck: true })
    expect(result).toEqual({ upserted: 0, skipped: 1 })
    // Without outcomes no row can be named, so a stale/unknown tally cannot be withheld
    // precisely: acknowledging it would discard the measurement. Refuse and retry.
    for (const status of ['stale', 'unknown'] as const) {
      const unhealthy = async () =>
        jsonResponse({
          upserted: 0,
          counts: { received: 1, written: 0, same: 0, protected: 0, stale: 0, unknown: 0, [status]: 1 }
        })
      await expect(uploadSnapshots(config, snapshots, unhealthy, { skipSnapshotCheck: true })).rejects.toThrow(
        /invalid response/
      )
    }
  })

  test('an old server without counts keeps skipped at zero in skip mode', async () => {
    const snapshots = largeSnapshotSet().slice(0, 1)
    const fetch = async () => jsonResponse({ upserted: 1 })
    const result = await uploadSnapshots(config, snapshots, fetch, { skipSnapshotCheck: true })
    expect(result).toEqual({ upserted: 1, skipped: 0 })
  })
})

// The upload carries the bearer token, and a redirect would replay the request — header
// and all — at a Location the server chose. `redirect: 'manual'` is what stops fetch from
// following it; without it the header crosses to whatever host the 3xx names.
describe('uploadSnapshots redirect handling', () => {
  test('asks fetch not to follow redirects', async () => {
    const seen: Array<RequestInit['redirect']> = []
    const fetch = async (_url: string, init: RequestInit) => {
      seen.push(init.redirect)
      return {
        ok: true,
        async json() {
          return { existing: [], upserted: 0 }
        }
      } as Response
    }

    await uploadSnapshots(
      { endpoint: 'https://tokenboard.example.com/api/v1/ingest', uploadToken: 't', timezone: 'UTC' },
      [],
      fetch
    )

    expect(seen).toEqual(['manual'])
  })

  test('reports a redirect instead of accepting its body', async () => {
    const fetch = async () =>
      ({ ok: false, status: 307, headers: new Headers({ location: 'https://evil.example/' }) }) as Response

    await expect(
      uploadSnapshots(
        { endpoint: 'https://tokenboard.example.com/api/v1/ingest', uploadToken: 't', timezone: 'UTC' },
        [],
        fetch
      )
    ).rejects.toThrow(/status 307/)
  })
})
