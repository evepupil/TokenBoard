import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

// D1 rejects LIKE/GLOB patterns longer than 50 bytes, and these SQL files run against the
// remote database during deploy — a long pattern fails there, after migrations have applied,
// rather than in any local test. The node:sqlite engine never enforces the limit, so it is
// asserted statically over every deploy-time file.
describe('deploy SQL LIKE/GLOB patterns', () => {
  test('stay within the D1 50-byte limit', () => {
    const files = [
      ...readdirSync('db')
        .filter((name) => name.endsWith('.sql'))
        .map((name) => join('db', name)),
      ...readdirSync('db/migrations')
        .filter((name) => name.endsWith('.sql'))
        .map((name) => join('db/migrations', name))
    ]
    expect(files.length).toBeGreaterThan(10)

    const offenders: string[] = []
    for (const file of files) {
      const sql = readFileSync(file, 'utf8')
      for (const match of sql.matchAll(/\b(?:LIKE|GLOB)\s+'([^']*)'/gi)) {
        const bytes = new TextEncoder().encode(match[1] ?? '').length
        if (bytes > 50) offenders.push(`${file}: ${bytes}-byte pattern`)
      }
    }

    expect(offenders).toEqual([])
  })
})
