import { renameSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildDiagramMapping, parseDiagramSource, parseGeneratedMarker, type DiagramSource, type GeneratedMarker } from './diagramSources.ts'
import { renderMermaidToText } from './mermaidAscii.ts'
import { listMarkdownFiles } from './check-text-diagrams.ts'
import { extractFencedBlocks, isTextDiagramBlock } from './textDiagramChecker.ts'

export interface DiagramDiagnostic { code: string; path: string; message: string }
export type Renderer = (source: string) => Promise<string>

interface Options { cwd: string; check: boolean; documents?: string[]; renderer?: Renderer }

function sourceFiles(cwd: string): string[] {
  const root = resolve(cwd, 'docs/diagrams')
  const files: string[] = []
  for (const file of new Bun.Glob('**/*.mmd').scanSync({ cwd: root, onlyFiles: true })) {
    files.push(`docs/diagrams/${file}`)
  }
  return files.sort()
}

export async function generateDiagrams(options: Options): Promise<DiagramDiagnostic[]> {
  const { cwd, check } = options
  const renderer = options.renderer ?? renderMermaidToText
  const sources: DiagramSource[] = []
  for (const path of sourceFiles(cwd)) {
    sources.push(...parseDiagramSource(path, await Bun.file(resolve(cwd, path)).text()))
  }
  const documents = listMarkdownFiles(cwd, options.documents ?? [])
  const diagnostics: DiagramDiagnostic[] = []
  const allMarkers: GeneratedMarker[] = []
  const inputs: Array<{
    path: string
    absolute: string
    content: string
    lines: string[]
    targets: Array<{ marker: GeneratedMarker; start: number; end: number }>
  }> = []
  for (const path of documents) {
    const absolute = resolve(cwd, path)
    const content = await Bun.file(absolute).text()
    const lines = content.split('\n')
    const targets: Array<{ marker: GeneratedMarker; start: number; end: number }> = []
    for (let index = 0; index < lines.length; index++) {
      if (!lines[index].includes('<!--') || !lines[index].includes('text-diagram:')) continue
      const marker = parseGeneratedMarker(path, lines[index])
      if (lines[index + 1] !== '```text') {
        diagnostics.push({ code: 'MISSING_TEXT_FENCE', path, message: `line ${index + 2}` })
        continue
      }
      let end = index + 2
      while (end < lines.length && lines[end] !== '```') end++
      if (end === lines.length) {
        diagnostics.push({ code: 'UNTERMINATED_DIAGRAM', path, message: `line ${index + 2}` })
        continue
      }
      allMarkers.push(marker)
      targets.push({ marker, start: index + 2, end })
    }
    inputs.push({ path, absolute, content, lines, targets })
  }
  const mapping = buildDiagramMapping(
    sources,
    allMarkers,
    options.documents === undefined || options.documents.length === 0,
  )
  for (const input of inputs) {
    const markedFenceLines = new Set(input.targets.map(target => target.start))
    for (const block of extractFencedBlocks(input.content)) {
      if (!isTextDiagramBlock(block) || markedFenceLines.has(block.openingLine)) continue
      diagnostics.push({ code: 'UNMIGRATED_DIAGRAM', path: input.path, message: `line ${block.openingLine}` })
    }
    const replacements: Array<{ start: number; end: number; text: string }> = []
    for (const target of input.targets) {
      const key = `${target.marker.sourcePath}#${target.marker.id}`
      const rendered = await renderer(mapping.get(key)!.mermaid)
      if (!rendered) throw new Error(`${input.path}: empty rendered output for ${key}`)
      const current = input.lines.slice(target.start, target.end).join('\n')
      if (check && current !== rendered) {
        diagnostics.push({ code: 'STALE_DIAGRAM', path: input.path, message: key })
      }
      replacements.push({ start: target.start, end: target.end, text: rendered })
    }
    if (!check && replacements.length > 0) {
      let updated = input.content
      for (const replacement of [...replacements].sort((a, b) => b.start - a.start)) {
        const currentLines = updated.split('\n')
        updated = [...currentLines.slice(0, replacement.start), ...replacement.text.split('\n'), ...currentLines.slice(replacement.end)].join('\n')
      }
      const temporary = `${input.absolute}.tmp-${process.pid}`
      writeFileSync(temporary, updated)
      renameSync(temporary, input.absolute)
    }
  }
  return diagnostics.sort((a, b) => a.path.localeCompare(b.path) || a.code.localeCompare(b.code))
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const check = args.includes('--check')
  const documents = args.filter(arg => arg !== '--check')
  try {
    const diagnostics = await generateDiagrams({ cwd: process.cwd(), check, documents })
    for (const diagnostic of diagnostics) console.error(`${diagnostic.path}: ${diagnostic.code}: ${diagnostic.message}`)
    process.exitCode = diagnostics.length > 0 ? 1 : 0
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  }
}
