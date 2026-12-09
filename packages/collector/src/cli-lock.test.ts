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
  // One real acquisition collides with the held lock, then the deadline expires.
  vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(35_001)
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
