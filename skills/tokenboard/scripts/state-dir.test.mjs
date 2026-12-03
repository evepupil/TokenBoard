import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assertStateDirNotSymlink } from './state-dir.mjs'

test('state dir guard accepts a missing directory and a real directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-state-guard-'))
  try {
    assert.doesNotThrow(() => assertStateDirNotSymlink(join(root, 'missing')))
    mkdirSync(join(root, 'real'))
    assert.doesNotThrow(() => assertStateDirNotSymlink(join(root, 'real')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('state dir guard rejects a regular file', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-state-guard-file-'))
  try {
    writeFileSync(join(root, 'file'), 'x')
    assert.throws(() => assertStateDirNotSymlink(join(root, 'file')), /is not a directory/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// `link/` makes lstat follow the final link and report the target, and `link/.` resolves
// through the link while surviving a separator-only trim; the probe has to be the cleaned path
// or the guard exists but never fires.
test('state dir guard rejects a symlink written with a trailing separator or dot', () => {
  if (process.platform === 'win32') return
  const root = mkdtempSync(join(tmpdir(), 'tokenboard-state-guard-link-'))
  const real = join(root, 'real')
  mkdirSync(real, { recursive: true })
  const link = join(root, 'link')
  symlinkSync(real, link)
  try {
    for (const stateDir of [`${link}/`, `${link}/.`]) {
      assert.throws(
        () => assertStateDirNotSymlink(stateDir),
        /must not be a symbolic link/,
        `stateDir ${stateDir} must not slip past the guard`
      )
    }
    assert.deepEqual(readdirSync(real), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('state dir guard inspects the cleaned path', () => {
  const seen = []
  assert.doesNotThrow(() =>
    assertStateDirNotSymlink(' /state/. ', {
      lstat: (target) => {
        seen.push(target)
        const error = new Error('missing')
        error.code = 'ENOENT'
        throw error
      }
    })
  )
  assert.deepEqual(seen, [join('/', 'state')])
})
