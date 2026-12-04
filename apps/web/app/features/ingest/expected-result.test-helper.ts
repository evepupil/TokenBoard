import type { IngestOutcomeCounts, IngestResult } from './repository/upsert'
import type { IngestRowOutcome } from './repository/outcomes'

// Builds the full ingest response for an expectation from the two fields a case cares
// about. `received` follows the server invariant: every posted row is either written or
// named by exactly one outcome.
export function expectedIngestResult(upserted: number, outcomes: IngestRowOutcome[]): IngestResult {
  const counts: IngestOutcomeCounts = {
    received: upserted + outcomes.length,
    written: upserted,
    same: 0,
    protected: 0,
    stale: 0,
    unknown: 0
  }
  for (const outcome of outcomes) counts[outcome.status] += 1
  return { upserted, outcomes, counts }
}
