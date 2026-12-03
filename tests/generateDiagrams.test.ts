import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { generateDiagrams } from '../scripts/generate-diagrams.ts'

function fixture(): { cwd: string; document: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'generate-diagrams-'))
  const document = join(cwd, 'docs/example.md')
  const source = join(cwd, 'docs/diagrams/example.mmd')
  mkdirSync(dirname(document), { recursive: true })
  mkdirSync(dirname(source), { recursive: true })
  writeFileSync(source, '%% @diagram d001\nflowchart TD\nA --> B\n')
  writeFileSync(document, `<!-- text-diagram: docs/diagrams/example.mmd#d001 -->\n\`\`\`text\nold\n\`\`\`\n`)
  for (const args of [['init', '-q'], ['add', '.']]) {
    const result = Bun.spawnSync({ cmd: ['git', ...args], cwd, stdout: 'pipe', stderr: 'pipe' })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
  return { cwd, document }
}

test('writes generated output atomically and checks without writing', async () => {
  const { cwd, document } = fixture()
  try {
    const renderer = async (source: string) => `rendered:${source.includes('A --> B')}`
    expect(await generateDiagrams({ cwd, check: false, renderer })).toEqual([])
    expect(readFileSync(document, 'utf8')).toContain('rendered:true')
    expect(await generateDiagrams({ cwd, check: true, renderer })).toEqual([])
    writeFileSync(document, readFileSync(document, 'utf8').replace('rendered:true', 'stale'))
    const diagnostics = await generateDiagrams({ cwd, check: true, renderer })
    expect(diagnostics.map(d => d.code)).toEqual(['STALE_DIAGRAM'])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('rejects missing targets and never writes on renderer failure', async () => {
  const { cwd, document } = fixture()
  try {
    const before = readFileSync(document, 'utf8')
    await expect(generateDiagrams({
      cwd, check: false, renderer: async () => { throw new Error('bad Mermaid') },
    })).rejects.toThrow('bad Mermaid')
    expect(readFileSync(document, 'utf8')).toBe(before)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
