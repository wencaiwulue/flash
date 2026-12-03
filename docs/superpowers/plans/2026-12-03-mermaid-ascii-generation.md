# Mermaid-ascii 生成式文本图 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用固定版本 mermaid-ascii 从 Mermaid 源确定性生成全仓 452 个文本图块，并让现有 checker 只做只读兜底。

**Architecture:** 外部 `.mmd` 文件按文档镜像路径组织，使用源内唯一 ID；Markdown 的 HTML 标记通过 `路径#ID` 指向源图。`diagramSources.ts` 负责解析和映射，`mermaidAscii.ts` 负责固定二进制，`generate-diagrams.ts` 负责原子写入或只读比较。

**Tech Stack:** Bun 1.3.14、TypeScript、`bun:test`、Go 版 `AlexanderGrooff/mermaid-ascii` 1.6.2、GitHub Releases、SHA-256。

## Global Constraints

- 主责 spec：`docs/superpowers/specs/2026-12-03-mermaid-ascii-generation-design.md`。
- 渲染器固定为 Go 版 `AlexanderGrooff/mermaid-ascii` **1.6.2**；不使用 npm `mermaid-ascii`、WASM 或 `latest`。
- 全量迁移 **452 块 / 87 个文档**；不自动从 ASCII 反推语义，逐块人工确认节点、连接、标题和标签。
- 图 ID 只在单个源文件内唯一；跨文件使用 `源文件路径#ID`。
- 只有显式生成模式可以写 Markdown；`--check`、现有 `check:diagrams` 和默认测试只读/无网络。
- 官方资产必须匹配平台/架构并依据官方 checksums 做 SHA-256；二进制缓存不入 Git。
- 生成输出不得含时间戳或随机元数据；同一源和版本必须得到同一文本。
- 不改变产品运行时、bundled 行为或 external-stubs 协议；不删除有语义的节点文字。唯一既有删除例外是 git-integration 的孤立第三箭头。
- 测试判定使用退出码 0 且无 `Failed test files`；提交尾部为 `Co-Authored-By: Kimi <noreply@moonshot.cn>`。
- 不暂存用户已有 upstream-config 未跟踪文件；不把 `/tmp` 中的研究/迁移辅助提交到仓库。
- 本计划文档自身在仓库扫描范围内：文内出现的标记示例一律写成转义或拆分形式（`&lt;!--`、`'<' + '!--'`、`<![-][-]`），避免被 `generate:diagrams --check` 当作真实生成标记。

## File Structure

- Create `scripts/diagramSources.ts`：Mermaid 源块、生成标记、双向映射。
- Create `scripts/mermaidAscii.ts`：平台资产、下载校验、缓存和进程渲染。
- Create `scripts/generate-diagrams.ts`：文档计划、原子生成、只读 check 和 CLI。
- Create `tests/diagramSources.test.ts`、`tests/mermaidAscii.test.ts`、`tests/generateDiagrams.test.ts`。
- Create `docs/diagrams/**`：全部 Mermaid 源。
- Modify `package.json`、`.github/workflows/ci.yml`、`docs/architecture/coverage/diagram-generation.yaml`。
- Modify 87 个现有 Markdown：只改图块和生成标记。

### 全量迁移通用步骤

后续每个迁移任务都必须对**本任务列出的全部文件**执行：

1. 用 `bun run check:diagrams -- <文件...>` 读取当前块边界；逐块人工把原节点、边、标题和标签写成 Mermaid，不能按旧坐标机械翻译。
2. 在对应 `docs/diagrams/...mmd` 中按原顺序添加 `%% @diagram dNNN` 和源图；已有 ID 不重排。
3. 在 Markdown 每个旧块前添加 HTML 注释生成标记（`&lt;!-- text-diagram: <源路径>#<ID> --&gt;`，实际写入时 `&lt;`/`&gt;` 为字面 `<`/`>`），随后运行 `bun run generate:diagrams -- <文件...>`，让生成器替换代码块。
4. 逐块检查生成结果和 `git diff`，核对文字标签与流向；随后运行 `bun run generate:diagrams -- --check <文件...>` 和 `bun run check:diagrams -- <文件...>`。
5. 只暂存本任务列出的 Markdown 和对应 `.mmd` 源文件并提交；不得暂存三个用户 upstream-config 未跟踪文件。

---

### Task 1: Mermaid 源解析与唯一映射

**Files:**
- Create: `scripts/diagramSources.ts`
- Create: `tests/diagramSources.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces: `DiagramSource`、`GeneratedMarker`、`parseDiagramSource(path, content)`、`parseGeneratedMarker(path, line)`、`buildDiagramMapping(sources, markers)`。

- [ ] **Step 1: 写失败的解析与映射测试**

```ts
import { expect, test } from 'bun:test'
import {
  buildDiagramMapping,
  parseDiagramSource,
  parseGeneratedMarker,
} from '../scripts/diagramSources.ts'

const source = `%% @diagram d001
flowchart TD
  A[Start] --> B[End]

%% @diagram d002
flowchart LR
  X --> Y
`

test('parses multiple source diagrams and generated markers', () => {
  const diagrams = parseDiagramSource('docs/diagrams/example.mmd', source)
  expect(diagrams.map(d => d.id)).toEqual(['d001', 'd002'])
  expect(diagrams[0].mermaid).toContain('A[Start] --> B[End]')
  const marker = parseGeneratedMarker(
    'docs/example.md',
    '<' + '!-- text-diagram: docs/diagrams/example.mmd#d001 -->',
  )
  expect(marker).toEqual({
    documentPath: 'docs/example.md',
    sourcePath: 'docs/diagrams/example.mmd',
    id: 'd001',
  })
  const mapping = buildDiagramMapping(diagrams, [marker])
  expect(mapping.get('docs/diagrams/example.mmd#d001')?.mermaid).toContain('flowchart TD')
})

test('rejects duplicate IDs, empty diagrams, malformed markers, and missing targets', () => {
  expect(() => parseDiagramSource('x.mmd', '%% @diagram d001\n')).toThrow('empty diagram')
  expect(() => parseDiagramSource('x.mmd', `${source}\n%% @diagram d001\nflowchart LR\nX --> Y`)).toThrow('duplicate diagram id')
  expect(() => parseGeneratedMarker('x.md', '<' + '!-- text-diagram: bad -->')).toThrow('invalid generated marker')
  const marker = parseGeneratedMarker('x.md', '<' + '!-- text-diagram: x.mmd#d001 -->')
  expect(() => buildDiagramMapping([], [marker])).toThrow('missing source')
})
```

- [ ] **Step 2: 验证测试因模块不存在而失败**

Run: `bun run test tests/diagramSources.test.ts`

Expected: 退出非 0，提示无法解析 `../scripts/diagramSources.ts`。

- [ ] **Step 3: 实现源解析和映射**

```ts
export interface DiagramSource {
  sourcePath: string
  id: string
  mermaid: string
}

export interface GeneratedMarker {
  documentPath: string
  sourcePath: string
  id: string
}

const DIAGRAM_HEADER = /^%%\s*@diagram\s+([a-z0-9-]+)\s*$/
const MARKER = /^<![-][-]\s*text-diagram:\s+(\S+)#([a-z0-9-]+)\s+-->\s*$/

export function parseDiagramSource(sourcePath: string, content: string): DiagramSource[] {
  const result: DiagramSource[] = []
  let id: string | null = null
  let lines: string[] = []
  const ids = new Set<string>()
  const finish = (): void => {
    if (id === null) return
    const mermaid = lines.join('\n').trim()
    if (!mermaid) throw new Error(`${sourcePath}: empty diagram ${id}`)
    result.push({ sourcePath, id, mermaid })
  }
  for (const line of content.split('\n')) {
    const match = line.match(DIAGRAM_HEADER)
    if (!match) {
      if (id !== null) lines.push(line)
      else if (line.trim()) throw new Error(`${sourcePath}: content before first diagram header`)
      continue
    }
    finish()
    id = match[1]
    if (ids.has(id)) throw new Error(`${sourcePath}: duplicate diagram id ${id}`)
    ids.add(id)
    lines = []
  }
  finish()
  if (result.length === 0) throw new Error(`${sourcePath}: no diagram headers`)
  return result
}

export function parseGeneratedMarker(documentPath: string, line: string): GeneratedMarker {
  const match = line.match(MARKER)
  if (!match) throw new Error(`${documentPath}: invalid generated marker: ${line}`)
  return { documentPath, sourcePath: match[1], id: match[2] }
}

export function buildDiagramMapping(
  sources: DiagramSource[],
  markers: GeneratedMarker[],
  requireAllSourcesUsed = true,
): Map<string, DiagramSource> {
  const mapping = new Map<string, DiagramSource>()
  for (const source of sources) {
    const key = `${source.sourcePath}#${source.id}`
    if (mapping.has(key)) throw new Error(`duplicate diagram key ${key}`)
    mapping.set(key, source)
  }
  const used = new Set<string>()
  for (const marker of markers) {
    const key = `${marker.sourcePath}#${marker.id}`
    if (!mapping.has(key)) throw new Error(`${marker.documentPath}: missing source ${key}`)
    if (used.has(key)) throw new Error(`duplicate generated marker target ${key}`)
    used.add(key)
  }
  for (const key of mapping.keys()) {
    if (requireAllSourcesUsed && !used.has(key)) {
      throw new Error(`source has no generated marker: ${key}`)
    }
  }
  return mapping
}
```

- [ ] **Step 4: 验证测试通过并提交**

Run: `bun run test tests/diagramSources.test.ts`

Expected: 退出 0，2 个测试通过。

```bash
git add -- scripts/diagramSources.ts tests/diagramSources.test.ts
git commit -m "Add Mermaid diagram source mapping" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 2: 固定二进制资产、checksum 与进程渲染

**Files:**
- Create: `scripts/mermaidAscii.ts`
- Create: `tests/mermaidAscii.test.ts`

**Interfaces:**
- Consumes: `DiagramSource.mermaid`。
- Produces: `mermaidAsciiAsset(platform, arch)`、`resolveMermaidAscii(options?)`、`renderMermaidToText(source, binary?)`。

- [ ] **Step 1: 写平台、校验和渲染失败测试**

```ts
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  mermaidAsciiAsset,
  renderMermaidToText,
  verifyMermaidAsciiChecksum,
} from '../scripts/mermaidAscii.ts'

test('maps all supported release assets', () => {
  expect(mermaidAsciiAsset('darwin', 'arm64')).toBe('mermaid-ascii_Darwin_arm64.tar.gz')
  expect(mermaidAsciiAsset('linux', 'x64')).toBe('mermaid-ascii_Linux_x86_64.tar.gz')
  expect(mermaidAsciiAsset('win32', 'x64')).toBe('mermaid-ascii_Windows_x86_64.zip')
  expect(() => mermaidAsciiAsset('freebsd', 'x64')).toThrow('unsupported platform')
})

test('accepts only the official checksum for the selected asset', () => {
  const root = mkdtempSync(join(tmpdir(), 'mermaid-ascii-checksum-'))
  try {
    const file = join(root, 'asset')
    writeFileSync(file, 'binary')
    const sha = createHash('sha256').update('binary').digest('hex')
    expect(() => verifyMermaidAsciiChecksum(file, `${sha}  mermaid-ascii_Darwin_arm64.tar.gz`, 'mermaid-ascii_Darwin_arm64.tar.gz')).not.toThrow()
    expect(() => verifyMermaidAsciiChecksum(file, `${'0'.repeat(64)}  mermaid-ascii_Darwin_arm64.tar.gz`, 'mermaid-ascii_Darwin_arm64.tar.gz')).toThrow('checksum mismatch')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('renders through stdin and rejects renderer failures', async () => {
  const script = `#!/bin/sh\ncat >/dev/null\nprintf '┌─┐\\n│A│\\n└─┘\\n'\n`
  const root = mkdtempSync(join(tmpdir(), 'mermaid-ascii-render-'))
  try {
    const binary = join(root, 'renderer')
    writeFileSync(binary, script, { mode: 0o755 })
    expect(await renderMermaidToText('flowchart TD\nA --> B', binary)).toBe('┌─┐\n│A│\n└─┘')
    const failing = join(root, 'failing')
    writeFileSync(failing, '#!/bin/sh\necho broken >&2\nexit 9\n', { mode: 0o755 })
    await expect(renderMermaidToText('flowchart TD\nA --> B', failing)).rejects.toThrow('renderer exited 9')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
```

- [ ] **Step 2: 验证模块缺失失败**

Run: `bun run test tests/mermaidAscii.test.ts`

Expected: 退出非 0，模块不存在。

- [ ] **Step 3: 实现资产、checksum、下载缓存和 stdin 渲染**

```ts
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const MERMAID_ASCII_VERSION = '1.6.2'
const RELEASE_ROOT = `https://github.com/AlexanderGrooff/mermaid-ascii/releases/download/${MERMAID_ASCII_VERSION}`

export function mermaidAsciiAsset(platform: string, arch: string): string {
  const names: Record<string, string> = {
    darwin: 'Darwin', linux: 'Linux', win32: 'Windows',
  }
  const architectures: Record<string, string> = {
    arm64: 'arm64', x64: 'x86_64', ia32: 'i386',
  }
  const os = names[platform]
  const cpu = architectures[arch]
  if (!os || !cpu) throw new Error(`unsupported platform: ${platform}/${arch}`)
  return `mermaid-ascii_${os}_${cpu}.${platform === 'win32' ? 'zip' : 'tar.gz'}`
}

export function verifyMermaidAsciiChecksum(
  assetPath: string,
  checksums: string,
  assetName: string,
): void {
  const expected = checksums.split('\n')
    .map(line => line.trim().split(/\s+/))
    .find(parts => parts.at(-1)?.replace(/^\.\//, '') === assetName)?.[0]
  if (!expected) throw new Error(`checksum not found for ${assetName}`)
  const actual = createHash('sha256').update(readFileSync(assetPath)).digest('hex')
  if (actual !== expected) throw new Error(`checksum mismatch for ${assetName}`)
}

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`download failed ${response.status}: ${url}`)
  return new Uint8Array(await response.arrayBuffer())
}

export async function resolveMermaidAscii(cwd = process.cwd()): Promise<string> {
  if (process.env.MERMAID_ASCII_BIN) return resolve(process.env.MERMAID_ASCII_BIN)
  const assetName = mermaidAsciiAsset(process.platform, process.arch)
  const directory = join(cwd, 'node_modules', '.cache', 'flash', 'mermaid-ascii', MERMAID_ASCII_VERSION, `${process.platform}-${process.arch}`)
  const executable = join(directory, process.platform === 'win32' ? 'mermaid-ascii.exe' : 'mermaid-ascii')
  if (existsSync(executable)) return executable
  mkdirSync(directory, { recursive: true })
  const [asset, checksums] = await Promise.all([
    download(`${RELEASE_ROOT}/${assetName}`),
    download(`${RELEASE_ROOT}/mermaid-ascii_${MERMAID_ASCII_VERSION}_checksums.txt`).then(bytes => new TextDecoder().decode(bytes)),
  ])
  const archive = join(directory, assetName)
  await Bun.write(archive, asset)
  verifyMermaidAsciiChecksum(archive, checksums, assetName)
  const result = Bun.spawnSync({
    cmd: assetName.endsWith('.zip')
      ? ['powershell', '-NoProfile', '-Command', `Expand-Archive -Force -LiteralPath '${archive}' -DestinationPath '${directory}'`]
      : ['tar', '-xzf', archive, '-C', directory],
    stdout: 'pipe', stderr: 'pipe',
  })
  if (result.exitCode !== 0) throw new Error(`extract failed: ${result.stderr}`)
  if (!existsSync(executable)) throw new Error(`release did not contain ${executable}`)
  if (process.platform !== 'win32') chmodSync(executable, 0o755)
  return executable
}

export async function renderMermaidToText(source: string, binary?: string): Promise<string> {
  const executable = binary ?? await resolveMermaidAscii()
  const child = Bun.spawn({
    cmd: [executable], stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  })
  child.stdin.write(source)
  child.stdin.end()
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  if (exitCode !== 0) throw new Error(`renderer exited ${exitCode}: ${stderr.trim()}`)
  const output = stdout.replace(/\r\n/g, '\n').replace(/\s+$/, '')
  if (!output) throw new Error('renderer produced empty output')
  return output
}
```

- [ ] **Step 4: 运行测试并做真实二进制 smoke**

Run: `bun run test tests/mermaidAscii.test.ts`

Expected: 退出 0，3 个测试通过。

Run: `MERMAID_ASCII_BIN=/tmp/mermaid-ascii-go/mermaid-ascii bun -e 'import { renderMermaidToText } from "./scripts/mermaidAscii.ts"; console.log(await renderMermaidToText("flowchart TD\n  A[检查 feature gate] -->|启用| B[解析 team_name 与当前上下文]\n  A -->|禁用| E[返回错误]"))'`

Expected: 输出包含中文节点、`启用`、`禁用` 和上下两个分支；无错误。

- [ ] **Step 5: 提交二进制模块**

```bash
git add -- scripts/mermaidAscii.ts tests/mermaidAscii.test.ts
git commit -m "Add pinned Mermaid ASCII renderer" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 3: 文档生成、只读 check 与 CLI

**Files:**
- Create: `scripts/generate-diagrams.ts`
- Create: `tests/generateDiagrams.test.ts`
- Modify: `package.json`

**Interfaces:**
- Consumes: Task 1 的映射接口、Task 2 的 `renderMermaidToText()`。
- Produces: `generateDiagrams({ cwd, check, documents, renderer })`、`bun run generate:diagrams [-- --check] [文档...]`。

- [ ] **Step 1: 写 fake renderer 的生成、只读和失败测试**

```ts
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
  writeFileSync(source, '%% @diagram d001\nflowchart TD\nA --> B\n')
  writeFileSync(document, '<' + '!-- text-diagram: docs/diagrams/example.mmd#d001 -->' + '\n\`\`\`text\nold\n\`\`\`\n')
  for (const args of [['init', '-q'], ['add', '.']]) {
    const result = Bun.spawnSync({ cmd: ['git', ...args], cwd, stdout: 'pipe', stderr: 'pipe' })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
  return { cwd, document }
}

test('writes generated output atomically and checks without writing', async () => {
  const { cwd, document } = fixture()
  const renderer = async (source: string) => `rendered:${source.includes('A --> B')}`
  expect(await generateDiagrams({ cwd, check: false, renderer })).toEqual([])
  expect(readFileSync(document, 'utf8')).toContain('rendered:true')
  expect(await generateDiagrams({ cwd, check: true, renderer })).toEqual([])
  writeFileSync(document, readFileSync(document, 'utf8').replace('rendered:true', 'stale'))
  const diagnostics = await generateDiagrams({ cwd, check: true, renderer })
  expect(diagnostics.map(d => d.code)).toEqual(['STALE_DIAGRAM'])
})

test('rejects missing targets and never writes on renderer failure', async () => {
  const { cwd, document } = fixture()
  const before = readFileSync(document, 'utf8')
  await expect(generateDiagrams({
    cwd, check: false, renderer: async () => { throw new Error('bad Mermaid') },
  })).rejects.toThrow('bad Mermaid')
  expect(readFileSync(document, 'utf8')).toBe(before)
})
```

- [ ] **Step 2: 验证生成器模块缺失失败**

Run: `bun run test tests/generateDiagrams.test.ts`

Expected: 退出非 0，模块不存在。

- [ ] **Step 3: 实现文档计划和 CLI**

```ts
import { renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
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
      if (!lines[index].includes('<' + '!--') || !lines[index].includes('text-diagram:')) continue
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
```

`package.json` 的 scripts 增加：

```json
"generate:diagrams": "bun scripts/generate-diagrams.ts",
```

目标 fence 行号直接使用 `target.start`，全局 marker 在全部输入扫描完成后统一校验； scoped 检查不会把其他文档的源误判为未使用。

- [ ] **Step 4: 运行测试并提交**

Run: `bun run test tests/generateDiagrams.test.ts tests/diagramSources.test.ts tests/mermaidAscii.test.ts`

Expected: 全部退出 0；文档只在 `check: false` 时改变。

```bash
git add -- scripts/generate-diagrams.ts tests/generateDiagrams.test.ts package.json
git commit -m "Generate Markdown diagrams from Mermaid" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 4: 试点迁移三个反馈文件

**Files:**
- Modify: `docs/superpowers/specs/2026-11-12-build-feature-profile-design.md`
- Modify: `docs/superpowers/specs/2026-11-12-cli-startup-design.md`
- Modify: `docs/superpowers/specs/2026-11-12-agent-swarms-design.md`
- Create: `docs/diagrams/superpowers/specs/2026-11-12-build-feature-profile-design.mmd`
- Create: `docs/diagrams/superpowers/specs/2026-11-12-cli-startup-design.mmd`
- Create: `docs/diagrams/superpowers/specs/2026-11-12-agent-swarms-design.mmd`

**Interfaces:**
- Consumes: `generate:diagrams` 写入和 `--check`。
- Produces: 三个文件的全部旧图块均转为 Mermaid 源和生成标记。

- [ ] **Step 1: 按全局迁移步骤人工编写三个文件的 Mermaid 源**

先处理实际反馈的决策分支：分叉标签必须成为 Mermaid edge label，不能保留为漂浮文字。每个现有块按原顺序使用 `d001`、`d002` 等 ID，并在 Markdown 旧块前添加对应标记。

- [ ] **Step 2: 生成并审查三个文件**

Run: `bun run generate:diagrams -- docs/superpowers/specs/2026-11-12-build-feature-profile-design.md docs/superpowers/specs/2026-11-12-cli-startup-design.md docs/superpowers/specs/2026-11-12-agent-swarms-design.md`

Expected: 退出 0；只替换三个文件中的图块。

Run: `bun run generate:diagrams -- --check docs/superpowers/specs/2026-11-12-build-feature-profile-design.md docs/superpowers/specs/2026-11-12-cli-startup-design.md docs/superpowers/specs/2026-11-12-agent-swarms-design.md`

Expected: 退出 0，无 `UNMIGRATED_DIAGRAM` 或 `STALE_DIAGRAM`。

- [ ] **Step 3: 验证并提交试点**

Run: `bun run check:diagrams -- docs/superpowers/specs/2026-11-12-build-feature-profile-design.md docs/superpowers/specs/2026-11-12-cli-startup-design.md docs/superpowers/specs/2026-11-12-agent-swarms-design.md`

Expected: 退出 0。逐块核对原图文字、分支和标签。

```bash
git add -- docs/superpowers/specs/2026-11-12-build-feature-profile-design.md docs/superpowers/specs/2026-11-12-cli-startup-design.md docs/superpowers/specs/2026-11-12-agent-swarms-design.md docs/diagrams/superpowers/specs/2026-11-12-build-feature-profile-design.mmd docs/diagrams/superpowers/specs/2026-11-12-cli-startup-design.mmd docs/diagrams/superpowers/specs/2026-11-12-agent-swarms-design.mmd
git commit -m "Migrate feedback diagrams to Mermaid sources" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 5: 迁移根目录、external-stubs、status 和 date-based 文档

**Files:**
- Modify: `README.md`、`README.zh-CN.md`
- Modify: `docs/external-stubs/contracts/bash-prompt-rules.md`、`computer-use-backends.md`、`inbound-envelope.md`、`open-chrome.md`、`open-runner-v1.md`、`peer-messaging.md`
- Modify: `docs/status/design-docs-completeness-audit/01-startup-context-model.md`
- Modify: `docs/superpowers/specs/2026-11-11-date-based-commit-design-docs-design.md`
- Create: 按 spec 镜像规则对应的 10 个 `.mmd` 文件。

**Interfaces:**
- Consumes: 全局迁移步骤。
- Produces: 本任务 10 个文档全部完成生成标记和 Mermaid 源。

- [ ] **Step 1: 按全局迁移步骤处理全部 10 个文档；README 双语图保持同一语义。**
- [ ] **Step 2: 对本任务路径运行生成、`--check` 和 `check:diagrams`，全部退出 0。**
- [ ] **Step 3: 审查文字和流向，暂存本任务 Markdown 与对应 `.mmd`，提交 `Migrate root and contract diagrams to Mermaid`。**

### Task 6: 迁移 specs A（app-state 至 commands-framework）

**Files:**
- Modify: `2026-11-12-app-state-design.md`、`assistant-ui-design.md`、`attachments-design.md`、`auth-design.md`、`bridge-design.md`、`buddy-design.md`、`codebase-design-docs-design.md`、`commands-framework-design.md`，路径均为 `docs/superpowers/specs/`。
- Create: 对应的 8 个 `docs/diagrams/superpowers/specs/*.mmd`。
- Exclude: 已在 Task 4 完成的 build-feature-profile、cli-startup、agent-swarms。

**Interfaces:**
- Consumes: 全局迁移步骤。
- Produces: 本任务 8 个 spec 全部迁移完成。

- [ ] **Step 1: 按全局迁移步骤编写全部 Mermaid 源和标记。**
- [ ] **Step 2: 对本任务路径运行生成、`--check` 和 `check:diagrams`，全部退出 0。**
- [ ] **Step 3: 审查并提交 `Migrate application design diagrams to Mermaid`。**

### Task 7: 迁移 specs B（commit-attribution 至 external-feature-profile）

**Files:**
- Modify: `commit-attribution-design.md`、`computer-use-design.md`、`context-compaction-design.md`、`cost-tracking-design.md`、`daemon-background-design.md`、`data-structures-design.md`、`deep-link-design.md`、`diagnostics-design.md`、`experimental-features-design.md`、`external-feature-profile-design.md`，路径均为 `docs/superpowers/specs/2026-11-12-`。
- Create: 对应的 10 个 Mermaid 源文件。

**Interfaces:**
- Consumes: 全局迁移步骤。
- Produces: 本任务 10 个 spec 全部迁移完成。

- [ ] **Step 1: 按全局迁移步骤处理全部 10 个文件。**
- [ ] **Step 2: 对本任务路径运行生成、`--check` 和 `check:diagrams`，全部退出 0。**
- [ ] **Step 3: 审查并提交 `Migrate execution design diagrams to Mermaid`。**

### Task 8: 迁移 specs C（external-stubs 至 mcp）

**Files:**
- Modify: `external-stubs-design.md`、`file-tools-design.md`、`git-integration-design.md`、`help-feedback-design.md`、`hooks-system-design.md`、`ide-integration-design.md`、`ink-platform-design.md`、`lsp-design.md`、`magic-docs-design.md`、`mcp-design.md`，均位于 `docs/superpowers/specs/2026-11-12-`。
- Create: 对应的 10 个 Mermaid 源文件。

**Interfaces:**
- Consumes: 全局迁移步骤。
- Produces: 本任务 10 个 spec 全部迁移完成。

- [ ] **Step 1: 按全局迁移步骤处理全部 10 个文件；保留 git-integration 已修正的双分支，不恢复孤立第三箭头。**
- [ ] **Step 2: 对本任务路径运行生成、`--check` 和 `check:diagrams`，全部退出 0。**
- [ ] **Step 3: 审查并提交 `Migrate integration design diagrams to Mermaid`。**

### Task 9: 迁移 specs D（memory 至 plan-worktree）

**Files:**
- Modify: `memory-design.md`、`messaging-primitives-design.md`、`model-api-design.md`、`native-installer-design.md`、`network-security-design.md`、`notifications-design.md`、`onboarding-ui-design.md`、`open-runner-design.md`、`permissions-design.md`、`plan-worktree-design.md`，均位于 `docs/superpowers/specs/2026-11-12-`。
- Create: 对应的 10 个 Mermaid 源文件。

**Interfaces:**
- Consumes: 全局迁移步骤。
- Produces: 本任务 10 个 spec 全部迁移完成。

- [ ] **Step 1: 按全局迁移步骤处理全部 10 个文件。**
- [ ] **Step 2: 对本任务路径运行生成、`--check` 和 `check:diagrams`，全部退出 0。**
- [ ] **Step 3: 审查并提交 `Migrate state and model diagrams to Mermaid`。**

### Task 10: 迁移 specs E（platform-integrations 至 sdk-type-generation）

**Files:**
- Modify: `platform-integrations-design.md`、`plugins-design.md`、`query-core-design.md`、`remote-control-design.md`、`repl-input-design.md`、`review-analysis-design.md`、`runtime-lifecycle-design.md`、`scheduling-design.md`、`sdk-query-sessions-design.md`、`sdk-type-generation-design.md`，均位于 `docs/superpowers/specs/2026-11-12-`。
- Create: 对应的 10 个 Mermaid 源文件。

**Interfaces:**
- Consumes: 全局迁移步骤。
- Produces: 本任务 10 个 spec 全部迁移完成。

- [ ] **Step 1: 按全局迁移步骤处理全部 10 个文件。**
- [ ] **Step 2: 对本任务路径运行生成、`--check` 和 `check:diagrams`，全部退出 0。**
- [ ] **Step 3: 审查并提交 `Migrate platform and runtime diagrams to Mermaid`。**

### Task 11: 迁移 specs F（session-persistence 至 test-validation）

**Files:**
- Modify: `session-persistence-design.md`、`session-search-recovery-design.md`、`sessions-share-design.md`、`settings-design.md`、`shell-tools-design.md`、`skills-design.md`、`ssh-design.md`、`telemetry-design.md`、`teleport-design.md`、`test-validation-design.md`，均位于 `docs/superpowers/specs/2026-11-12-`。
- Create: 对应的 10 个 Mermaid 源文件。

**Interfaces:**
- Consumes: 全局迁移步骤。
- Produces: 本任务 10 个 spec 全部迁移完成。

- [ ] **Step 1: 按全局迁移步骤处理全部 10 个文件。**
- [ ] **Step 2: 对本任务路径运行生成、`--check` 和 `check:diagrams`，全部退出 0。**
- [ ] **Step 3: 审查并提交 `Migrate session and validation diagrams to Mermaid`。**

### Task 12: 迁移 specs G（text-formatting 至 readme-language-split）

**Files:**
- Modify: `text-formatting-design.md`、`tool-framework-design.md`、`ui-rendering-design.md`、`voice-assistant-design.md`、`web-tools-design.md`、`workflow-design.md`、`workspace-ui-design.md`，均位于 `docs/superpowers/specs/2026-11-12-`。
- Modify: `docs/superpowers/specs/2026-11-13-playwright-chrome-lifecycle-design.md`、`2026-11-13-task-system-design.md`、`2026-11-14-readme-language-split-design.md`。
- Create: 对应的 10 个 Mermaid 源文件。

**Interfaces:**
- Consumes: 全局迁移步骤。
- Produces: 本任务 10 个 spec 全部迁移完成。

- [ ] **Step 1: 按全局迁移步骤处理全部 10 个文件。**
- [ ] **Step 2: 对本任务路径运行生成、`--check` 和 `check:diagrams`，全部退出 0。**
- [ ] **Step 3: 审查并提交 `Migrate UI and workflow diagrams to Mermaid`。**

### Task 13: 迁移剩余 specs 与文本图工程文档

**Files:**
- Modify: `docs/superpowers/specs/2026-11-14-sh-installer-design.md`
- Modify: `docs/superpowers/specs/2026-11-16-upstream-configuration-alignment-design.md`
- Modify: `docs/superpowers/specs/2026-11-16-webbrowser-bundled-support-design.md`
- Modify: `docs/superpowers/specs/2026-11-18-config-acceptance-suite-design.md`
- Modify: `docs/superpowers/specs/2026-11-28-agent-sdk-integration-testing-design.md`
- Modify: `docs/superpowers/specs/2026-12-02-text-diagram-alignment-design.md`
- Create: 对应的 6 个 Mermaid 源文件。

**Interfaces:**
- Consumes: 全局迁移步骤。
- Produces: 本任务 6 个 spec 全部迁移完成。

- [ ] **Step 1: 按全局迁移步骤处理全部 6 个文件。**
- [ ] **Step 2: 对本任务路径运行生成、`--check` 和 `check:diagrams`，全部退出 0。**
- [ ] **Step 3: 审查并提交 `Migrate remaining design diagrams to Mermaid`。**

### Task 14: Coverage、CI 和全仓最终验收

**Files:**
- Modify: `docs/architecture/coverage/diagram-generation.yaml`
- Modify: `.github/workflows/ci.yml`
- Modify: `docs/superpowers/plans/2026-12-03-mermaid-ascii-generation.md`

**Interfaces:**
- Consumes: 全部源和生成标记。
- Produces: 完整 coverage、真实 CI 生成检查和全仓零差异。

- [ ] **Step 1: 完成 coverage**

将 `groups: []` 替换为：

```yaml
groups:
  - id: diagram-generation-scripts
    kind: script
    section: 4
    summary: Mermaid source mapping, pinned renderer installation, and atomic generation.
    files:
      - scripts/diagramSources.ts
      - scripts/mermaidAscii.ts
      - scripts/generate-diagrams.ts
  - id: diagram-generation-tests
    kind: test
    section: 7
    summary: Source, renderer, generation, failure, and real-repository verification.
    files:
      - tests/diagramSources.test.ts
      - tests/mermaidAscii.test.ts
      - tests/generateDiagrams.test.ts
```

- [ ] **Step 2: 在 CI 的 design-docs 检查前加入真实生成检查**

```yaml
      - name: Check generated diagrams
        run: bun run generate:diagrams -- --check
```

现有 `Check text diagrams` 保持独立运行，不合并两个检查。

- [ ] **Step 3: 核对计划与实现说明**

确认 Task 3 使用目标 fence 行号和全局 marker 集合；实现变化必须回写到本计划，不保留与实际代码不一致的伪代码。

- [ ] **Step 4: 运行完整验收**

Run: `bun run generate:diagrams -- --check`

Expected: 退出 0；452 个标记有唯一源，无 `UNMIGRATED_DIAGRAM`。

Run: `bun run check:diagrams && bun scripts/check-design-docs.ts && bun run typecheck && bun run build && bun run test`

Expected: 整条链退出 0；无 `Failed test files`。

- [ ] **Step 5: 提交最终门禁**

```bash
git add -- docs/architecture/coverage/diagram-generation.yaml .github/workflows/ci.yml docs/superpowers/plans/2026-12-03-mermaid-ascii-generation.md
git commit -m "Gate generated diagrams in CI" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```
