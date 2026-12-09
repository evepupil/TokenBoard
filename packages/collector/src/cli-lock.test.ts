import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { runCollectorCli } from './cli'
import { withCursorLock } from './providers/session-cursor-store'

const dirs: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function heldLock(name: string) {
  const dir = await mkdtemp(join(tmpdir(), 'tokenboard-cli-lock-'))
  dirs.push(dir)
  await writeFile(join(dir, `${name}.lock`), JSON.stringify({ pid: process.pid, token: 'held-fixture' }))
  // The first two reads pin the acquisition window's start at 0; every later
  // read sits past the 35s deadline, so the lock attempt collides once and the
  // deadline check then ends the loop. Later values grow by 60s per read, so
  // however many extra Date.now calls future code adds before the lock, any
  // shifted `startedAt` still leaves the deadline read a full minute ahead and
  // the loop terminates instead of spinning.
  let reads = 0
  vi.spyOn(Date, 'now').mockImplementation(() => {
    reads += 1
    return reads <= 2 ? 0 : 60_000 * reads
  })
  return dir
}

test.each(['preview', 'sync', 'warm-hooks', 'hook-sync'])(
  'defers %s when the collector run lock stays held',
  async (command) => {
    const dir = await heldLock('collector-run')
    const collect = vi.fn(async () => [])
    const upload = vi.fn(async () => ({}))
    const stderr: string[] = []
    const result = await runCollectorCli(
      [command === 'hook-sync' ? 'sync' : command, '--source', 'codex'],
      {
        TOKENBOARD_STATE_DIR: dir,
        TOKENBOARD_HOOK_MODE: command === 'hook-sync' ? '1' : undefined
      },
      {
        stdout: () => undefined,
        stderr: (line) => stderr.push(line),
        collectClaudeCodeUsage: collect,
        collectCodexUsage: collect,
        uploadSnapshots: upload,
        withCursorLock
      }
    )
    expect(result).toBe(75)
    expect(stderr.join('\n')).toContain('Timed out waiting for cursor lock:')
    expect(collect).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
  }
)

test('does not reclassify a source cursor timeout as a run-lock timeout', async () => {
  const dir = await heldLock('codex-cursor.json')
  const result = await runCollectorCli(
    ['preview', '--source', 'codex'],
    {
      TOKENBOARD_STATE_DIR: dir
    },
    {
      stdout: () => undefined,
      stderr: () => undefined,
      collectClaudeCodeUsage: async () => [],
      collectCodexUsage: () => withCursorLock(join(dir, 'codex-cursor.json'), async () => []),
      uploadSnapshots: async () => ({}),
      withCursorLock: async (_path, callback) => callback()
    }
  )
  expect(result).toBe(1)
})
