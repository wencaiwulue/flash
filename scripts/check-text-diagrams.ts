import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  checkTextDiagram,
  type TextDiagramDiagnostic,
} from './textDiagramChecker.ts'

export function listMarkdownFiles(cwd: string, requested: string[] = []): string[] {
  const pathspecs = requested.length > 0 ? requested : ['*.md']
  const result = Bun.spawnSync({
    cmd: [
      'git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z',
      '--', ':(exclude).claude/worktrees/**', ...pathspecs,
    ],
    cwd, stdout: 'pipe', stderr: 'pipe',
  })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim())
  return [...new Set(result.stdout.toString().split('\0')
    .filter(path => path.endsWith('.md')))].sort()
}

function compareDiagnostics(a: TextDiagramDiagnostic, b: TextDiagramDiagnostic): number {
  return a.path.localeCompare(b.path) || a.line - b.line || a.code.localeCompare(b.code)
}

export function formatTextDiagramDiagnostic(diagnostic: TextDiagramDiagnostic): string {
  const expected = diagnostic.expectedColumn === undefined
    ? '' : ` expected column ${diagnostic.expectedColumn + 1}`
  const actual = diagnostic.actualColumn === undefined
    ? '' : `, actual column ${diagnostic.actualColumn + 1}`
  return `${diagnostic.path}:${diagnostic.line}: ${diagnostic.code} ${diagnostic.message}${expected}${actual}`
}

interface Logger {
  log(message: string): void
  error(message: string): void
}

export async function runTextDiagramCli(
  cwd: string,
  requested: string[] = [],
  logger: Logger = console,
): Promise<number> {
  try {
    const files = listMarkdownFiles(cwd, requested)
    const diagnostics: TextDiagramDiagnostic[] = []
    for (const file of files) {
      const content = await readFile(resolve(cwd, file), 'utf8')
      diagnostics.push(...checkTextDiagram(file, content))
    }
    diagnostics.sort(compareDiagnostics)
    for (const diagnostic of diagnostics) logger.log(formatTextDiagramDiagnostic(diagnostic))
    const failedFiles = new Set(diagnostics.map(diagnostic => diagnostic.path)).size
    logger.log(`Text diagrams: ${diagnostics.length} errors in ${failedFiles} files`)
    return diagnostics.length > 0 ? 1 : 0
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error))
    return 2
  }
}

if (import.meta.main) {
  process.exitCode = await runTextDiagramCli(process.cwd(), process.argv.slice(2))
}
