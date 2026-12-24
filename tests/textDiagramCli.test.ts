import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

let cwd: string
const checker = resolve(import.meta.dir, '../scripts/check-text-diagrams.ts')
const valid = '```text\n┌───┐\n│ a │\n└───┘\n```\n'
const invalid = '```text\n┌──────┐\n│ 中文│\n└──────┘\n```\n'

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'text-diagram-cli-'))
  git('init', '-q')
})

afterEach(() => rmSync(cwd, { recursive: true, force: true }))

function put(path: string, content: string): void {
  const absolute = join(cwd, path)
  mkdirSync(dirname(absolute), { recursive: true })
  writeFileSync(absolute, content)
}

function git(...args: string[]): void {
  const result = Bun.spawnSync({ cmd: ['git', ...args], cwd, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}

function run(...args: string[]): { exitCode: number; output: string } {
  const result = Bun.spawnSync({
    cmd: [process.execPath, checker, ...args], cwd,
    stdout: 'pipe', stderr: 'pipe',
  })
  return { exitCode: result.exitCode, output: `${result.stdout}\n${result.stderr}` }
}

test('returns zero for clean tracked and untracked Markdown without writing it', () => {
  put('docs/valid.md', valid)
  git('add', 'docs/valid.md')
  put('docs/untracked.md', valid)
  const before = readFileSync(join(cwd, 'docs/untracked.md'), 'utf8')
  const result = run()
  expect(result.exitCode).toBe(0)
  expect(result.output).toContain('Text diagrams: 0 errors in 0 files')
  expect(readFileSync(join(cwd, 'docs/untracked.md'), 'utf8')).toBe(before)
})

test('returns one with one-based columns and supports directory pathspecs', () => {
  put('docs/a.md', invalid)
  put('docs/bad.md', invalid)
  put('other/valid.md', valid)
  const result = run('docs')
  expect(result.exitCode).toBe(1)
  expect(result.output).toContain('docs/bad.md:3: BOX_ROW_WIDTH')
  expect(result.output).toContain('expected column 8, actual column 7')
  expect(result.output.indexOf('docs/a.md')).toBeLessThan(result.output.indexOf('docs/bad.md'))
  expect(result.output).not.toContain('other/valid.md')
})

test('supports an exact tracked Markdown path with worktree exclusion enabled', () => {
  put('docs/bad.md', invalid)
  git('add', 'docs/bad.md')
  const result = run('docs/bad.md')
  expect(result.exitCode).toBe(1)
  expect(result.output).toContain('docs/bad.md:3: BOX_ROW_WIDTH')
})

test('excludes nested worktrees and returns two outside Git', () => {
  put('.claude/worktrees/copy/bad.md', invalid)
  put('valid.md', valid)
  expect(run().exitCode).toBe(0)
  const outside = mkdtempSync(join(tmpdir(), 'text-diagram-no-git-'))
  try {
    const result = Bun.spawnSync({
      cmd: [process.execPath, checker], cwd: outside, stdout: 'pipe', stderr: 'pipe',
    })
    expect(result.exitCode).toBe(2)
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
})

test('returns two when a tracked Markdown file cannot be read', () => {
  put('docs/missing.md', valid)
  git('add', 'docs/missing.md')
  rmSync(join(cwd, 'docs/missing.md'))
  const result = run()
  expect(result.exitCode).toBe(2)
  expect(result.output).toContain('ENOENT')
})
