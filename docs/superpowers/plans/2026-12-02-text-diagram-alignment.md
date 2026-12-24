# 全仓 Markdown 文本框线图对齐 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复全仓现有 Markdown 文本框线图的显示列错位，并交付只读校验器、真实仓库回归测试和 CI 门禁。

**Architecture:** `scripts/textDiagramChecker.ts` 提供无副作用的 fenced-block 提取、显示列映射和结构化诊断；`scripts/check-text-diagrams.ts` 只负责 Git 文件发现、读取、排序、输出和退出码。先以 fixture 驱动校验规则，再分批修复文档，最后启用真实仓库零诊断测试、coverage 和 CI。

**Tech Stack:** Bun 1.3.14、TypeScript、`bun:test`、Git pathspec、现有 `src/ink/stringWidth.ts` 与 `src/utils/intl.ts`。

## Global Constraints

- 主责设计：`docs/superpowers/specs/2026-12-02-text-diagram-alignment-design.md`；用户已审阅该设计，最终文档任务将其状态从 `draft` 改为 `approved`。
- 保留文本图，不迁移 Mermaid，不提供 `--fix`，不新增运行时依赖或文件级忽略清单。
- 只修改图内空白、边框和连接位置；不改变节点、流向、产品命名、正文或 external-stubs 协议。
- 只检查无语言标记或 info 为 `text`、`txt`、`plaintext`、`ascii` 的 fenced block；`ts`、`diff` 等其他语言块即使包含测试用错误图也跳过。
- 行号为 1-based；内部显示列和诊断结构化字段为 0-based，CLI 输出显示列时加 1。
- 使用 `stringWidth()` 计算终端显示单元，不使用 JS `string.length` 作为视觉宽度。
- Git 默认扫描 tracked 与非 ignored untracked Markdown，排除 `.claude/worktrees/**`；CLI 可接收文件或目录 pathspec 以分批检查。
- `bun run test` 通过 `scripts/test.ts` 逐文件顺序执行，必须以退出码 0 且无 `Failed test files` 为准。
- 每个提交结尾必须包含 `Co-Authored-By: Kimi <noreply@moonshot.cn>`。
- 不暂存用户已有工作：`.claude/worktrees/`、`docs/architecture/coverage/upstream-config-b0-baseline.yaml`、`docs/status/design-docs-completeness-audit/pr-20-post-merge-audit.md`、`docs/superpowers/plans/2026-11-16-upstream-config-b0-baseline.md`、`docs/superpowers/specs/2026-11-16-upstream-config-b0-baseline-design.md`。
- `docs/status/design-docs-completeness-audit/README.md` 在原工作区的修改内容已包含于 native worktree 基线 `10f4354`，当前为 tracked clean；本任务可正常提交其中纯图形行修改，不得包含其他正文变化。

### 文档修复操作契约

所有文档修复任务都按诊断执行以下具体规则，而不是整文件重写：

| 诊断 | 修复动作 |
|---|---|
| `BOX_WIDTH_MISMATCH` | 以内容所需最大显示宽度加左右各至少一个空格确定框宽；同步调整顶边、底边和所有中间行，不只拉长某一条边。 |
| `BOX_ROW_WIDTH` | 若内容未溢出，只在右边框前增加或删除空格；若内容已溢出，加宽整个框并同步全部边行。 |
| `BOX_SIDE_MISMATCH` | 恢复缺失侧边或校正左侧缩进；如果根因是内容过宽，先按上一行规则加宽整个框。 |
| `CONNECTOR_COLUMN_MISMATCH` | 调整竖线专用行或箭头的左侧空格，使连接点同列；存在多个候选连接点时人工结合邻近正文确认，不猜测。 |
| `TREE_INDENT_MISMATCH` | 保留 `├─` 的祖先竖线，移除已由 `└─` 关闭层级的竖线；只改树形前缀。 |
| `UNCLOSED_BOX` | 根据相同层级的顶边和邻近正文补齐底边；若顶边实际是普通文本，则把 fence info 改成准确的语言，而不是伪造框。 |
| `TAB_IN_DIAGRAM` | 用显示列等价的空格替换 Tab，并重新运行该校验。 |

修复后必须查看逐行 diff。合法图触发误报时，先回到校验器任务增加最小失败 fixture、收窄规则并提交校验器修正，再恢复文档批次；不得添加豁免。

## File Structure

- `scripts/textDiagramChecker.ts`：纯函数、诊断类型、矩形/连接/树形规则。
- `scripts/check-text-diagrams.ts`：Git pathspec 发现、文件读取、诊断格式化和退出码。
- `tests/textDiagramChecker.test.ts`：纯规则 fixture；最终加入真实仓库扫描。
- `tests/textDiagramCli.test.ts`：临时 Git 仓库中的 CLI 退出码、输出、pathspec 和只读性。
- `package.json`：增加 `check:diagrams`。
- `.github/workflows/ci.yml`：文档修复完成后增加独立 CI 步骤。
- `docs/architecture/coverage/documentation-system.yaml`：将新脚本和测试归入 `documentation-system`。
- `docs/superpowers/specs/2026-11-12-codebase-design-docs-design.md`：补充主责 spec 的校验边界与测试证据。
- 下列文档批次：只修改实际产生诊断的图形行，干净文件不变。

---

### Task 1: Fenced Block 提取与显示列映射

**Files:**
- Create: `scripts/textDiagramChecker.ts`
- Create: `tests/textDiagramChecker.test.ts`

**Interfaces:**
- Consumes: `stringWidth(text: string): number`；`getGraphemeSegmenter(): Intl.Segmenter`。
- Produces: `SourceLine`、`FencedBlock`、`DisplayLine`、`TextDiagramDiagnostic`、`extractFencedBlocks(content)`、`toDisplayLine(line)`、`checkTextDiagram(path, content)`。

- [ ] **Step 1: 写失败的提取、宽度和语言边界测试**

```ts
import { expect, test } from 'bun:test'
import {
  checkTextDiagram,
  extractFencedBlocks,
  toDisplayLine,
} from '../scripts/textDiagramChecker.ts'

test('extracts backtick and tilde blocks with absolute source lines', () => {
  const blocks = extractFencedBlocks([
    'before',
    '```text',
    '┌──┐',
    '└──┘',
    '```',
    '~~~ascii',
    '┌──┐',
    '└──┘',
    '~~~',
  ].join('\n'))
  expect(blocks.map(block => ({ info: block.info, openingLine: block.openingLine }))).toEqual([
    { info: 'text', openingLine: 2 },
    { info: 'ascii', openingLine: 6 },
  ])
  expect(blocks[0].lines.map(line => line.number)).toEqual([3, 4])
  expect(blocks[1].lines.map(line => line.number)).toEqual([7, 8])
  expect(extractFencedBlocks('~~~text\n┌──┐')).toEqual([
    expect.objectContaining({ info: 'text', openingLine: 1 }),
  ])
})

test('maps CJK graphemes to terminal display cells', () => {
  const line = toDisplayLine({ number: 1, text: '│中文│' })
  expect(line.width).toBe(6)
  expect([...line.cells.entries()]).toEqual([
    [0, '│'], [1, '中'], [3, '文'], [5, '│'],
  ])
})

test('checks tabs only in text-like diagram blocks', () => {
  const source = '```text\n┌──┐\n│\t│\n└──┘\n```\n'
  expect(checkTextDiagram('tab.md', source)).toEqual([
    expect.objectContaining({ line: 3, code: 'TAB_IN_DIAGRAM' }),
  ])
  expect(checkTextDiagram('code.md', '```ts\nconst tab = "│\\t│"\n```\n')).toEqual([])
})

test('ignores non-text fences even when they contain malformed diagrams', () => {
  const source = '```ts\nconst broken = `\n┌──┐\n│ 中文│\n└──┘\n`\n```\n'
  expect(checkTextDiagram('fixture.md', source)).toEqual([])
})
```

- [ ] **Step 2: 运行测试并确认模块缺失导致失败**

Run: `bun run test tests/textDiagramChecker.test.ts`

Expected: 退出码非 0，错误包含无法解析 `../scripts/textDiagramChecker.ts`。

- [ ] **Step 3: 实现纯模块基础接口**

```ts
import { stringWidth } from '../src/ink/stringWidth.ts'
import { getGraphemeSegmenter } from '../src/utils/intl.ts'

export type TextDiagramDiagnosticCode =
  | 'TAB_IN_DIAGRAM'
  | 'UNCLOSED_BOX'
  | 'BOX_WIDTH_MISMATCH'
  | 'BOX_SIDE_MISMATCH'
  | 'BOX_ROW_WIDTH'
  | 'CONNECTOR_COLUMN_MISMATCH'
  | 'TREE_INDENT_MISMATCH'

export interface TextDiagramDiagnostic {
  path: string
  line: number
  code: TextDiagramDiagnosticCode
  message: string
  expectedColumn?: number
  actualColumn?: number
}

export interface SourceLine {
  number: number
  text: string
}

export interface FencedBlock {
  info: string
  openingLine: number
  lines: SourceLine[]
}

export interface DisplayLine extends SourceLine {
  cells: Map<number, string>
  width: number
}

const TEXT_FENCES = new Set(['', 'text', 'txt', 'plaintext', 'ascii'])
const DIAGRAM_CHARACTERS = /[┌┐└┘├┤┬┴┼│─]/

export function extractFencedBlocks(content: string): FencedBlock[] {
  const blocks: FencedBlock[] = []
  let open: { marker: '`' | '~'; length: number; block: FencedBlock } | null = null
  const lines = content.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const text = lines[index].replace(/\r$/, '')
    if (!open) {
      const match = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
      if (!match) continue
      const marker = match[1][0] as '`' | '~'
      if (marker === '`' && match[2].includes('`')) continue
      open = {
        marker,
        length: match[1].length,
        block: {
          info: match[2].trim().split(/\s+/, 1)[0].toLowerCase(),
          openingLine: index + 1,
          lines: [],
        },
      }
      continue
    }
    const closing = new RegExp(`^ {0,3}\\${open.marker}{${open.length},}[ \\t]*$`)
    if (closing.test(text)) {
      blocks.push(open.block)
      open = null
    } else {
      open.block.lines.push({ number: index + 1, text })
    }
  }
  if (open) blocks.push(open.block)
  return blocks
}

export function toDisplayLine(line: SourceLine): DisplayLine {
  const cells = new Map<number, string>()
  let width = 0
  for (const part of getGraphemeSegmenter().segment(line.text)) {
    cells.set(width, part.segment)
    width += stringWidth(part.segment)
  }
  return { ...line, cells, width }
}

export function isTextDiagramBlock(block: FencedBlock): boolean {
  return TEXT_FENCES.has(block.info)
    && block.lines.some(line => DIAGRAM_CHARACTERS.test(line.text))
}

export function checkTextDiagram(path: string, content: string): TextDiagramDiagnostic[] {
  const diagnostics: TextDiagramDiagnostic[] = []
  for (const block of extractFencedBlocks(content)) {
    if (!isTextDiagramBlock(block)) continue
    for (const line of block.lines) {
      if (!line.text.includes('\t')) continue
      diagnostics.push({
        path,
        line: line.number,
        code: 'TAB_IN_DIAGRAM',
        message: 'tab in text diagram; use spaces',
      })
    }
  }
  return diagnostics
}
```

- [ ] **Step 4: 运行测试并确认通过**

Run: `bun run test tests/textDiagramChecker.test.ts`

Expected: 退出码 0，4 个测试通过，无 `Failed test files`。

- [ ] **Step 5: 提交基础模块**

```bash
git add -- scripts/textDiagramChecker.ts tests/textDiagramChecker.test.ts
git commit -m "Add text diagram source parsing" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 2: 矩形框配对与边框诊断

**Files:**
- Modify: `scripts/textDiagramChecker.ts`
- Modify: `tests/textDiagramChecker.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `DisplayLine`、`FencedBlock`、`TextDiagramDiagnostic`。
- Produces: 内部 `Border`、`Box`、`RectangleAnalysis`、`analyzeRectangles(block, path, lines)`；`checkTextDiagram()` 现在返回全部矩形诊断。

- [ ] **Step 1: 添加合法、错位、嵌套、并排和未闭合框测试**

```ts
test('accepts ASCII, CJK, nested, and side-by-side boxes', () => {
  const source = [
    '┌──────┐',
    '│ 中文 │',
    '└──────┘',
    '',
    '┌──────────┐',
    '│ ┌────┐   │',
    '│ │ ok │   │',
    '│ └────┘   │',
    '└──────────┘',
    '',
    '┌───┐ ┌───┐',
    '│ a │ │ b │',
    '└───┘ └───┘',
  ].join('\n')
  expect(checkTextDiagram('valid.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})

test('reports a CJK row whose right border is at the wrong display cell', () => {
  const source = '```text\n┌──────┐\n│ 中文│\n└──────┘\n```\n'
  expect(checkTextDiagram('cjk.md', source)).toEqual([
    expect.objectContaining({
      line: 3,
      code: 'BOX_ROW_WIDTH',
      expectedColumn: 7,
      actualColumn: 6,
    }),
  ])
})

test('distinguishes bottom width mismatch, missing side, and an unclosed box', () => {
  const mismatch = '```text\n┌────┐\n│ ok │\n└───┘\n```\n'
  expect(checkTextDiagram('width.md', mismatch)).toEqual([
    expect.objectContaining({ line: 4, code: 'BOX_WIDTH_MISMATCH' }),
  ])
  const missingRight = '```text\n┌────┐\n│ ok  \n└────┘\n```\n'
  expect(checkTextDiagram('side.md', missingRight)).toEqual([
    expect.objectContaining({ line: 3, code: 'BOX_SIDE_MISMATCH' }),
  ])
  const unclosed = '```text\n┌────┐\n│ ok │\n```\n'
  expect(checkTextDiagram('open.md', unclosed)).toEqual([
    expect.objectContaining({ line: 2, code: 'UNCLOSED_BOX' }),
  ])
})

test('does not interpret Markdown tables as boxes', () => {
  const source = '```text\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```\n'
  expect(checkTextDiagram('table.md', source)).toEqual([])
})
```

- [ ] **Step 2: 运行测试并确认矩形诊断缺失**

Run: `bun run test tests/textDiagramChecker.test.ts`

Expected: 退出码非 0；CJK、底边宽度或未闭合测试未得到预期诊断。

- [ ] **Step 3: 添加矩形识别和检查实现**

```ts
interface Border {
  line: DisplayLine
  index: number
  left: number
  right: number
}

interface Box {
  top: Border
  bottom: Border
}

interface RectangleAnalysis {
  boxes: Box[]
  diagnostics: TextDiagramDiagnostic[]
}

const HORIZONTAL = new Set(['─', '┬', '┴', '┼', '▼', '▲'])
const LEFT_SIDE = new Set(['│', '├', '┼'])
const RIGHT_SIDE = new Set(['│', '┤', '┼'])

function findBorders(
  line: DisplayLine,
  index: number,
  leftCharacter: '┌' | '└',
  rightCharacter: '┐' | '┘',
): Border[] {
  const entries = [...line.cells.entries()].sort((a, b) => a[0] - b[0])
  const borders: Border[] = []
  for (let start = 0; start < entries.length; start++) {
    const [left, character] = entries[start]
    if (character !== leftCharacter) continue
    for (let end = start + 1; end < entries.length; end++) {
      const [column, segment] = entries[end]
      if (column !== left + end - start) break
      if (segment === rightCharacter) {
        borders.push({ line, index, left, right: column })
        start = end
        break
      }
      if (!HORIZONTAL.has(segment)) break
    }
  }
  return borders
}

function analyzeRectangles(
  block: FencedBlock,
  path: string,
  lines = block.lines.map(toDisplayLine),
): RectangleAnalysis {
  const tops = lines.flatMap((line, index) => findBorders(line, index, '┌', '┐'))
  const bottoms = lines.flatMap((line, index) => findBorders(line, index, '└', '┘'))
  const usedBottoms = new Set<Border>()
  const boxes: Box[] = []
  const diagnostics: TextDiagramDiagnostic[] = []
  for (const top of tops) {
    const available = bottoms.filter(bottom => bottom.index > top.index && !usedBottoms.has(bottom))
    let bottom = available.find(candidate => candidate.left === top.left && candidate.right === top.right)
    if (!bottom) {
      const oneCornerAligned = available.filter(candidate => candidate.left === top.left || candidate.right === top.right)
      bottom = oneCornerAligned.sort((a, b) => a.index - b.index)[0]
    }
    if (!bottom) {
      diagnostics.push({
        path, line: top.line.number, code: 'UNCLOSED_BOX',
        message: 'box top has no identifiable bottom border',
        expectedColumn: top.right,
      })
      continue
    }
    usedBottoms.add(bottom)
    boxes.push({ top, bottom })
    if (bottom.left !== top.left || bottom.right !== top.right) {
      diagnostics.push({
        path, line: bottom.line.number, code: 'BOX_WIDTH_MISMATCH',
        message: 'bottom corners do not match top corners',
        expectedColumn: top.right, actualColumn: bottom.right,
      })
    }
    for (let index = top.index + 1; index < bottom.index; index++) {
      const line = lines[index]
      if (!LEFT_SIDE.has(line.cells.get(top.left) ?? '')) {
        diagnostics.push({
          path, line: line.number, code: 'BOX_SIDE_MISMATCH',
          message: 'left box side is missing or shifted',
          expectedColumn: top.left, actualColumn: line.cells.get(top.left) ? top.left : undefined,
        })
      }
      if (RIGHT_SIDE.has(line.cells.get(top.right) ?? '')) continue
      const actualRight = [...line.cells.entries()]
        .filter(([column, segment]) => column > top.left && RIGHT_SIDE.has(segment))
        .sort((a, b) => b[0] - a[0])[0]?.[0]
      diagnostics.push(actualRight === undefined ? {
        path, line: line.number, code: 'BOX_SIDE_MISMATCH',
        message: 'right box side is missing', expectedColumn: top.right,
      } : {
        path, line: line.number, code: 'BOX_ROW_WIDTH',
        message: 'right box side is at the wrong display cell',
        expectedColumn: top.right, actualColumn: actualRight,
      })
    }
  }
  return { boxes, diagnostics }
}
```

将 `checkTextDiagram()` 的循环体改为复用同一组显示行，并追加矩形诊断：

```ts
for (const block of extractFencedBlocks(content)) {
  if (!isTextDiagramBlock(block)) continue
  const lines = block.lines.map(toDisplayLine)
  for (const line of lines) {
    if (!line.text.includes('\t')) continue
    diagnostics.push({
      path, line: line.number, code: 'TAB_IN_DIAGRAM',
      message: 'tab in text diagram; use spaces',
    })
  }
  diagnostics.push(...analyzeRectangles(block, path, lines).diagnostics)
}
```

- [ ] **Step 4: 运行测试并修正坐标或配对错误**

Run: `bun run test tests/textDiagramChecker.test.ts`

Expected: 退出码 0，Task 1 和 Task 2 共 8 个测试通过。

- [ ] **Step 5: 提交矩形校验**

```bash
git add -- scripts/textDiagramChecker.ts tests/textDiagramChecker.test.ts
git commit -m "Check text diagram box alignment" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 3: 明确连接线与树形前缀校验

**Files:**
- Modify: `scripts/textDiagramChecker.ts`
- Modify: `tests/textDiagramChecker.test.ts`

**Interfaces:**
- Consumes: `RectangleAnalysis.boxes`、`Border.index`、`DisplayLine.cells`。
- Produces: 内部 `checkConnectors()`、`checkTreePrefixes()`；公开入口仍为 `checkTextDiagram(path, content)`。

- [ ] **Step 1: 添加连接、树形和模糊图跳过测试**

```ts
test('checks unique vertical connectors between box borders', () => {
  const valid = [
    '┌───┐', '│ a │', '└─┬─┘', '  │', '┌─▼─┐', '│ b │', '└───┘',
  ].join('\n')
  const invalid = valid.replace('\n  │\n', '\n │\n')
  expect(checkTextDiagram('connector.md', `\`\`\`text\n${valid}\n\`\`\`\n`)).toEqual([])
  expect(checkTextDiagram('connector.md', `\`\`\`text\n${invalid}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ code: 'CONNECTOR_COLUMN_MISMATCH', line: 5 }),
  ])
})

test('checks open ancestor guides in explicit tree prefixes', () => {
  const valid = [
    'root', '├─ a', '│  ├─ a1', '│  └─ a2', '└─ b', '   ├─ b1',
  ].join('\n')
  const invalid = valid.replace('│  └─ a2', '   └─ a2')
  expect(checkTextDiagram('tree.md', `\`\`\`text\n${valid}\n\`\`\`\n`)).toEqual([])
  expect(checkTextDiagram('tree.md', `\`\`\`text\n${invalid}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ code: 'TREE_INDENT_MISMATCH' }),
  ])
  const missingContinuationGuide = valid.replace('│  ├─ a1', '│  ├─ a1\n   continuation')
  expect(checkTextDiagram('tree.md', `\`\`\`text\n${missingContinuationGuide}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ code: 'TREE_INDENT_MISMATCH' }),
  ])
})

test('skips ambiguous multi-connectors and tree text owned by boxes', () => {
  const source = [
    '┌──────────┐',
    '│ ├─ root  │',
    '│ │  child │',
    '└──────────┘',
    '│ │',
    '▼ ▼',
  ].join('\n')
  expect(checkTextDiagram('ambiguous.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})
```

- [ ] **Step 2: 运行测试并确认连接和树形诊断缺失**

Run: `bun run test tests/textDiagramChecker.test.ts`

Expected: 退出码非 0；新增的连接和树形测试失败。

- [ ] **Step 3: 实现保守连接与树形规则**

```ts
function connectorColumns(line: DisplayLine): number[] {
  const entries = [...line.cells.entries()]
    .filter(([, segment]) => segment !== ' ')
  if (entries.length === 0 || entries.some(([, segment]) => !'│▼▲'.includes(segment))) return []
  return entries.map(([column]) => column)
}

function borderPoints(border: Border, characters: Set<string>): number[] {
  return [...border.line.cells.entries()]
    .filter(([column, segment]) => column > border.left && column < border.right && characters.has(segment))
    .map(([column]) => column)
}

function checkConnectors(
  path: string,
  lines: DisplayLine[],
  boxes: Box[],
): TextDiagramDiagnostic[] {
  const diagnostics: TextDiagramDiagnostic[] = []
  const junctions = new Set(['┬', '┴', '┼'])
  const arrows = new Set(['┬', '┴', '┼', '▼', '▲'])
  for (let index = 0; index < lines.length; index++) {
    if (boxes.some(box => box.top.index < index && index < box.bottom.index)) continue
    const columns = connectorColumns(lines[index])
    if (columns.length !== 1) continue
    const actualColumn = columns[0]
    const above = boxes.filter(box => box.bottom.index === index - 1)
    const below = boxes.filter(box => box.top.index === index + 1)
    const candidates: number[] = []
    if (above.length === 1) candidates.push(...borderPoints(above[0].bottom, junctions))
    if (below.length === 1) candidates.push(...borderPoints(below[0].top, arrows))
    const uniqueCandidates = [...new Set(candidates)]
    if (uniqueCandidates.length !== 1 || uniqueCandidates[0] === actualColumn) continue
    diagnostics.push({
      path, line: lines[index].number, code: 'CONNECTOR_COLUMN_MISMATCH',
      message: 'vertical connector does not meet its unique border point',
      expectedColumn: uniqueCandidates[0], actualColumn,
    })
  }
  return diagnostics
}

function firstDifference(expected: number[], actual: number[]): { expected?: number; actual?: number } {
  const length = Math.max(expected.length, actual.length)
  for (let index = 0; index < length; index++) {
    if (expected[index] !== actual[index]) return { expected: expected[index], actual: actual[index] }
  }
  return {}
}

function checkTreePrefixes(
  path: string,
  lines: DisplayLine[],
  boxes: Box[],
): TextDiagramDiagnostic[] {
  const diagnostics: TextDiagramDiagnostic[] = []
  let openAncestors: number[] = []
  let active = false
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (!line.text.trim() || boxes.some(box => box.top.index <= index && index <= box.bottom.index)) {
      openAncestors = []
      active = false
      continue
    }
    const entries = [...line.cells.entries()].sort((a, b) => a[0] - b[0])
    const branch = entries.find(([column, segment]) =>
      (segment === '├' || segment === '└') && line.cells.get(column + 1) === '─')
    const leadingPrefixEnd = entries.find(([, segment]) => segment !== ' ' && segment !== '│')?.[0] ?? line.width
    const prefixEnd = branch?.[0] ?? leadingPrefixEnd
    const prefix = entries.filter(([column]) => column < prefixEnd)
    const validPrefix = prefix.every(([, segment]) => segment === ' ' || segment === '│')
    const verticals = prefix.filter(([, segment]) => segment === '│').map(([column]) => column)
    if (!validPrefix || (!branch && (!active || verticals.length === 0))) {
      openAncestors = []
      active = false
      continue
    }
    const expected = openAncestors.filter(column => column < prefixEnd)
    if (expected.join(',') !== verticals.join(',')) {
      const difference = firstDifference(expected, verticals)
      diagnostics.push({
        path, line: line.number, code: 'TREE_INDENT_MISMATCH',
        message: 'tree guides do not match open ancestors',
        expectedColumn: difference.expected, actualColumn: difference.actual,
      })
    }
    if (branch) {
      const [column, segment] = branch
      openAncestors = openAncestors.filter(ancestor => ancestor < column)
      if (segment === '├') openAncestors.push(column)
      active = true
    }
  }
  return diagnostics
}
```

在 `checkTextDiagram()` 中只分析一次矩形，并追加两个规则：

```ts
const rectangles = analyzeRectangles(block, path, lines)
diagnostics.push(...rectangles.diagnostics)
diagnostics.push(...checkConnectors(path, lines, rectangles.boxes))
diagnostics.push(...checkTreePrefixes(path, lines, rectangles.boxes))
```

- [ ] **Step 4: 运行测试并确认全部通过**

Run: `bun run test tests/textDiagramChecker.test.ts`

Expected: 退出码 0，累计 11 个测试通过，无 `Failed test files`。

- [ ] **Step 5: 提交连接与树形校验**

```bash
git add -- scripts/textDiagramChecker.ts tests/textDiagramChecker.test.ts
git commit -m "Check text diagram connector alignment" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 4: 只读 CLI、Git Pathspec 与 package 命令

**Files:**
- Create: `scripts/check-text-diagrams.ts`
- Create: `tests/textDiagramCli.test.ts`
- Modify: `package.json:17-27`

**Interfaces:**
- Consumes: `checkTextDiagram(path, content)` 和 `TextDiagramDiagnostic`。
- Produces: `listMarkdownFiles(cwd, pathspecs?)`、`runTextDiagramCli(cwd, pathspecs?, logger?)`、`bun run check:diagrams -- [pathspec ...]`。

- [ ] **Step 1: 写临时 Git 仓库 CLI 测试**

```ts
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
```

- [ ] **Step 2: 运行测试并确认 CLI 不存在**

Run: `bun run test tests/textDiagramCli.test.ts`

Expected: 退出码非 0，子进程无法加载 `scripts/check-text-diagrams.ts`。

- [ ] **Step 3: 实现 CLI**

```ts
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
```

- [ ] **Step 4: 添加 package 命令**

将 `package.json` 的 scripts 改为：

```json
"scripts": {
  "dev": "bun run --hot src/entrypoints/cli.tsx",
  "start": "bun run src/entrypoints/cli.tsx",
  "build": "bun scripts/build.ts && bun run build:types",
  "build:binary": "bun scripts/build-binary.ts",
  "build:types": "tsc --emitDeclarationOnly --noEmit false --outDir dist/types",
  "check:diagrams": "bun scripts/check-text-diagrams.ts",
  "generate:sdk-types": "bun scripts/generate-sdk-types.ts",
  "typecheck": "tsc --noEmit",
  "test": "bun scripts/test.ts",
  "test:integration": "bun scripts/test-integration.ts"
}
```

- [ ] **Step 5: 运行 CLI 和纯模块测试**

Run: `bun run test tests/textDiagramChecker.test.ts tests/textDiagramCli.test.ts`

Expected: 两个测试文件均退出 0，累计 CLI 5 个测试通过，无 `Failed test files`。

Run: `bun run check:diagrams -- docs/superpowers/specs/2026-11-12-model-api-design.md`

Expected: 退出码 1，输出包含该文件的实际矩形诊断；不修改文件。

- [ ] **Step 6: 提交 CLI**

```bash
git add -- scripts/check-text-diagrams.ts tests/textDiagramCli.test.ts package.json
git commit -m "Add read-only text diagram checker CLI" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 5: 修复 specs 批次 A（date-based 至 daemon-background）

**Files:**
- Modify only where diagnostics occur:
  - `docs/superpowers/specs/2026-11-11-date-based-commit-design-docs-design.md`
  - `docs/superpowers/specs/2026-11-12-agent-swarms-design.md`
  - `docs/superpowers/specs/2026-11-12-app-state-design.md`
  - `docs/superpowers/specs/2026-11-12-assistant-ui-design.md`
  - `docs/superpowers/specs/2026-11-12-attachments-design.md`
  - `docs/superpowers/specs/2026-11-12-auth-design.md`
  - `docs/superpowers/specs/2026-11-12-bridge-design.md`
  - `docs/superpowers/specs/2026-11-12-buddy-design.md`
  - `docs/superpowers/specs/2026-11-12-build-feature-profile-design.md`
  - `docs/superpowers/specs/2026-11-12-cli-startup-design.md`
  - `docs/superpowers/specs/2026-11-12-codebase-design-docs-design.md`
  - `docs/superpowers/specs/2026-11-12-commands-framework-design.md`
  - `docs/superpowers/specs/2026-11-12-commit-attribution-design.md`
  - `docs/superpowers/specs/2026-11-12-computer-use-design.md`
  - `docs/superpowers/specs/2026-11-12-context-compaction-design.md`
  - `docs/superpowers/specs/2026-11-12-cost-tracking-design.md`
  - `docs/superpowers/specs/2026-11-12-daemon-background-design.md`

**Interfaces:**
- Consumes: `bun run check:diagrams -- <pathspec ...>` 和全局“文档修复操作契约”。
- Produces: 本批次零诊断；不改任何公开代码接口。

- [ ] **Step 1: 记录本批次诊断并逐图修复**

Run: `bun run check:diagrams -- docs/superpowers/specs/2026-11-11-date-based-commit-design-docs-design.md docs/superpowers/specs/2026-11-12-agent-swarms-design.md docs/superpowers/specs/2026-11-12-app-state-design.md docs/superpowers/specs/2026-11-12-assistant-ui-design.md docs/superpowers/specs/2026-11-12-attachments-design.md docs/superpowers/specs/2026-11-12-auth-design.md docs/superpowers/specs/2026-11-12-bridge-design.md docs/superpowers/specs/2026-11-12-buddy-design.md docs/superpowers/specs/2026-11-12-build-feature-profile-design.md docs/superpowers/specs/2026-11-12-cli-startup-design.md docs/superpowers/specs/2026-11-12-codebase-design-docs-design.md docs/superpowers/specs/2026-11-12-commands-framework-design.md docs/superpowers/specs/2026-11-12-commit-attribution-design.md docs/superpowers/specs/2026-11-12-computer-use-design.md docs/superpowers/specs/2026-11-12-context-compaction-design.md docs/superpowers/specs/2026-11-12-cost-tracking-design.md docs/superpowers/specs/2026-11-12-daemon-background-design.md`

Expected before repair: 对确有错误的文件退出 1。按全局修复契约逐条编辑；误报则先修校验器。

- [ ] **Step 2: 重新运行同一命令并检查 diff**

Run: 重新执行 Step 1 的命令。

Expected: 退出 0，`Text diagrams: 0 errors in 0 files`。

Run: `git diff --check -- docs/superpowers/specs && git diff --stat -- docs/superpowers/specs`

Expected: 无 whitespace 错误；统计只包含实际修复的本批次文件。

- [ ] **Step 3: 只暂存 tracked spec 修改并提交**

```bash
git diff --name-only -- docs/superpowers/specs | xargs git add --
git diff --cached --name-only
git commit -m "Align text diagrams in core design specs" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

Expected: 暂存清单不含任何未跟踪的 upstream-config 文档。

### Task 6: 修复 specs 批次 B（data-structures 至 model-api）

**Files:**
- Modify only where diagnostics occur:
  - `docs/superpowers/specs/2026-11-12-data-structures-design.md`
  - `docs/superpowers/specs/2026-11-12-deep-link-design.md`
  - `docs/superpowers/specs/2026-11-12-diagnostics-design.md`
  - `docs/superpowers/specs/2026-11-12-experimental-features-design.md`
  - `docs/superpowers/specs/2026-11-12-external-feature-profile-design.md`
  - `docs/superpowers/specs/2026-11-12-external-stubs-design.md`
  - `docs/superpowers/specs/2026-11-12-file-tools-design.md`
  - `docs/superpowers/specs/2026-11-12-git-integration-design.md`
  - `docs/superpowers/specs/2026-11-12-help-feedback-design.md`
  - `docs/superpowers/specs/2026-11-12-hooks-system-design.md`
  - `docs/superpowers/specs/2026-11-12-ide-integration-design.md`
  - `docs/superpowers/specs/2026-11-12-ink-platform-design.md`
  - `docs/superpowers/specs/2026-11-12-lsp-design.md`
  - `docs/superpowers/specs/2026-11-12-magic-docs-design.md`
  - `docs/superpowers/specs/2026-11-12-mcp-design.md`
  - `docs/superpowers/specs/2026-11-12-memory-design.md`
  - `docs/superpowers/specs/2026-11-12-messaging-primitives-design.md`
  - `docs/superpowers/specs/2026-11-12-model-api-design.md`

**Interfaces:**
- Consumes: 全局“文档修复操作契约”与 CLI pathspec。
- Produces: 本批次零诊断，无代码接口变化。

- [ ] **Step 1: 修复本批次全部诊断，并保留代表性 model-api 精确结果**

Run: `bun run check:diagrams -- docs/superpowers/specs/2026-11-12-data-structures-design.md docs/superpowers/specs/2026-11-12-deep-link-design.md docs/superpowers/specs/2026-11-12-diagnostics-design.md docs/superpowers/specs/2026-11-12-experimental-features-design.md docs/superpowers/specs/2026-11-12-external-feature-profile-design.md docs/superpowers/specs/2026-11-12-external-stubs-design.md docs/superpowers/specs/2026-11-12-file-tools-design.md docs/superpowers/specs/2026-11-12-git-integration-design.md docs/superpowers/specs/2026-11-12-help-feedback-design.md docs/superpowers/specs/2026-11-12-hooks-system-design.md docs/superpowers/specs/2026-11-12-ide-integration-design.md docs/superpowers/specs/2026-11-12-ink-platform-design.md docs/superpowers/specs/2026-11-12-lsp-design.md docs/superpowers/specs/2026-11-12-magic-docs-design.md docs/superpowers/specs/2026-11-12-mcp-design.md docs/superpowers/specs/2026-11-12-memory-design.md docs/superpowers/specs/2026-11-12-messaging-primitives-design.md docs/superpowers/specs/2026-11-12-model-api-design.md`

`model-api` 中以下行必须得到这些精确结果，其余行按诊断修复：

```diff
-│  └─ /model 命令                  → 模型选择 UI             │
+│  └─ /model 命令                  → 模型选择 UI              │
-│  Model API (本 spec)                                          │
+│  Model API (本 spec)                                        │
-│  ├─ 模型配置与选择 (src/utils/model/)                        │
+│  ├─ 模型配置与选择 (src/utils/model/)                       │
-│  外部 API                                                    │
+│  外部 API                                                   │
```

- [ ] **Step 2: 验证本批次零诊断和 diff**

Run: 重新执行 Step 1 的 CLI 命令。

Expected: 退出 0，`Text diagrams: 0 errors in 0 files`。

Run: `git diff --check -- docs/superpowers/specs && git diff -- docs/superpowers/specs/2026-11-12-model-api-design.md`

Expected: 无 whitespace 错误；model-api diff 只改变图内空格。

- [ ] **Step 3: 提交本批次**

```bash
git diff --name-only -- docs/superpowers/specs | xargs git add --
git diff --cached --name-only
git commit -m "Align text diagrams in API and integration specs" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 7: 修复 specs 批次 C（native-installer 至 session-persistence）

**Files:**
- Modify only where diagnostics occur:
  - `docs/superpowers/specs/2026-11-12-native-installer-design.md`
  - `docs/superpowers/specs/2026-11-12-network-security-design.md`
  - `docs/superpowers/specs/2026-11-12-notifications-design.md`
  - `docs/superpowers/specs/2026-11-12-onboarding-ui-design.md`
  - `docs/superpowers/specs/2026-11-12-open-runner-design.md`
  - `docs/superpowers/specs/2026-11-12-permissions-design.md`
  - `docs/superpowers/specs/2026-11-12-plan-worktree-design.md`
  - `docs/superpowers/specs/2026-11-12-platform-integrations-design.md`
  - `docs/superpowers/specs/2026-11-12-plugins-design.md`
  - `docs/superpowers/specs/2026-11-12-query-core-design.md`
  - `docs/superpowers/specs/2026-11-12-remote-control-design.md`
  - `docs/superpowers/specs/2026-11-12-repl-input-design.md`
  - `docs/superpowers/specs/2026-11-12-review-analysis-design.md`
  - `docs/superpowers/specs/2026-11-12-runtime-lifecycle-design.md`
  - `docs/superpowers/specs/2026-11-12-scheduling-design.md`
  - `docs/superpowers/specs/2026-11-12-sdk-query-sessions-design.md`
  - `docs/superpowers/specs/2026-11-12-sdk-type-generation-design.md`
  - `docs/superpowers/specs/2026-11-12-session-persistence-design.md`

**Interfaces:**
- Consumes: 全局“文档修复操作契约”与 CLI pathspec。
- Produces: 本批次零诊断，无代码接口变化。

- [ ] **Step 1: 输出并修复本批次诊断**

Run: `bun run check:diagrams -- docs/superpowers/specs/2026-11-12-native-installer-design.md docs/superpowers/specs/2026-11-12-network-security-design.md docs/superpowers/specs/2026-11-12-notifications-design.md docs/superpowers/specs/2026-11-12-onboarding-ui-design.md docs/superpowers/specs/2026-11-12-open-runner-design.md docs/superpowers/specs/2026-11-12-permissions-design.md docs/superpowers/specs/2026-11-12-plan-worktree-design.md docs/superpowers/specs/2026-11-12-platform-integrations-design.md docs/superpowers/specs/2026-11-12-plugins-design.md docs/superpowers/specs/2026-11-12-query-core-design.md docs/superpowers/specs/2026-11-12-remote-control-design.md docs/superpowers/specs/2026-11-12-repl-input-design.md docs/superpowers/specs/2026-11-12-review-analysis-design.md docs/superpowers/specs/2026-11-12-runtime-lifecycle-design.md docs/superpowers/specs/2026-11-12-scheduling-design.md docs/superpowers/specs/2026-11-12-sdk-query-sessions-design.md docs/superpowers/specs/2026-11-12-sdk-type-generation-design.md docs/superpowers/specs/2026-11-12-session-persistence-design.md`

Expected before repair: 对确有错误的文件退出 1。按全局契约逐条编辑，特别检查 plan-worktree 的嵌套框和连接点。

- [ ] **Step 2: 验证本批次**

Run: 重新执行 Step 1 的 CLI 命令。

Expected: 退出 0，`Text diagrams: 0 errors in 0 files`。

Run: `git diff --check -- docs/superpowers/specs && git diff -- docs/superpowers/specs/2026-11-12-plan-worktree-design.md`

Expected: 无 whitespace 错误；plan-worktree 的节点和流向文本不变。

- [ ] **Step 3: 提交本批次**

```bash
git diff --name-only -- docs/superpowers/specs | xargs git add --
git diff --cached --name-only
git commit -m "Align text diagrams in runtime and session specs" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 8: 修复 specs 批次 D（session-search 至 SDK integration）

**Files:**
- Modify only where diagnostics occur:
  - `docs/superpowers/specs/2026-11-12-session-search-recovery-design.md`
  - `docs/superpowers/specs/2026-11-12-sessions-share-design.md`
  - `docs/superpowers/specs/2026-11-12-settings-design.md`
  - `docs/superpowers/specs/2026-11-12-shell-tools-design.md`
  - `docs/superpowers/specs/2026-11-12-skills-design.md`
  - `docs/superpowers/specs/2026-11-12-ssh-design.md`
  - `docs/superpowers/specs/2026-11-12-telemetry-design.md`
  - `docs/superpowers/specs/2026-11-12-teleport-design.md`
  - `docs/superpowers/specs/2026-11-12-test-validation-design.md`
  - `docs/superpowers/specs/2026-11-12-text-formatting-design.md`
  - `docs/superpowers/specs/2026-11-12-tool-framework-design.md`
  - `docs/superpowers/specs/2026-11-12-ui-rendering-design.md`
  - `docs/superpowers/specs/2026-11-12-voice-assistant-design.md`
  - `docs/superpowers/specs/2026-11-12-web-tools-design.md`
  - `docs/superpowers/specs/2026-11-12-workflow-design.md`
  - `docs/superpowers/specs/2026-11-12-workspace-ui-design.md`
  - `docs/superpowers/specs/2026-11-13-playwright-chrome-lifecycle-design.md`
  - `docs/superpowers/specs/2026-11-13-task-system-design.md`
  - `docs/superpowers/specs/2026-11-14-readme-language-split-design.md`
  - `docs/superpowers/specs/2026-11-14-sh-installer-design.md`
  - `docs/superpowers/specs/2026-11-16-upstream-configuration-alignment-design.md`
  - `docs/superpowers/specs/2026-11-16-webbrowser-bundled-support-design.md`
  - `docs/superpowers/specs/2026-11-18-config-acceptance-suite-design.md`
  - `docs/superpowers/specs/2026-11-28-agent-sdk-integration-testing-design.md`

**Interfaces:**
- Consumes: 全局“文档修复操作契约”与 CLI pathspec。
- Produces: 本批次零诊断，无代码接口变化。

- [ ] **Step 1: 输出并修复本批次诊断**

Run: `bun run check:diagrams -- docs/superpowers/specs/2026-11-12-session-search-recovery-design.md docs/superpowers/specs/2026-11-12-sessions-share-design.md docs/superpowers/specs/2026-11-12-settings-design.md docs/superpowers/specs/2026-11-12-shell-tools-design.md docs/superpowers/specs/2026-11-12-skills-design.md docs/superpowers/specs/2026-11-12-ssh-design.md docs/superpowers/specs/2026-11-12-telemetry-design.md docs/superpowers/specs/2026-11-12-teleport-design.md docs/superpowers/specs/2026-11-12-test-validation-design.md docs/superpowers/specs/2026-11-12-text-formatting-design.md docs/superpowers/specs/2026-11-12-tool-framework-design.md docs/superpowers/specs/2026-11-12-ui-rendering-design.md docs/superpowers/specs/2026-11-12-voice-assistant-design.md docs/superpowers/specs/2026-11-12-web-tools-design.md docs/superpowers/specs/2026-11-12-workflow-design.md docs/superpowers/specs/2026-11-12-workspace-ui-design.md docs/superpowers/specs/2026-11-13-playwright-chrome-lifecycle-design.md docs/superpowers/specs/2026-11-13-task-system-design.md docs/superpowers/specs/2026-11-14-readme-language-split-design.md docs/superpowers/specs/2026-11-14-sh-installer-design.md docs/superpowers/specs/2026-11-16-upstream-configuration-alignment-design.md docs/superpowers/specs/2026-11-16-webbrowser-bundled-support-design.md docs/superpowers/specs/2026-11-18-config-acceptance-suite-design.md docs/superpowers/specs/2026-11-28-agent-sdk-integration-testing-design.md`

Expected before repair: 对确有错误的文件退出 1。按全局契约逐条编辑。

- [ ] **Step 2: 验证本批次零诊断**

Run: 重新执行 Step 1 的 CLI 命令。

Expected: 退出 0，`Text diagrams: 0 errors in 0 files`。

Run: `git diff --check -- docs/superpowers/specs`

Expected: 无 whitespace 错误。

- [ ] **Step 3: 提交本批次**

```bash
git diff --name-only -- docs/superpowers/specs | xargs git add --
git diff --cached --name-only
git commit -m "Align text diagrams in UI and platform specs" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

### Task 9: 修复 external-stubs、status、README 与本工程 spec

**Files:**
- Modify only where diagnostics occur:
  - `docs/external-stubs/contracts/bash-prompt-rules.md`
  - `docs/external-stubs/contracts/computer-use-backends.md`
  - `docs/external-stubs/contracts/inbound-envelope.md`
  - `docs/external-stubs/contracts/open-chrome.md`
  - `docs/external-stubs/contracts/open-runner-v1.md`
  - `docs/external-stubs/contracts/peer-messaging.md`
  - `docs/status/design-docs-completeness-audit/01-startup-context-model.md`
  - `docs/status/design-docs-completeness-audit/README.md`
  - `README.md`
  - `README.zh-CN.md`
  - `docs/superpowers/specs/2026-12-02-text-diagram-alignment-design.md`

**Interfaces:**
- Consumes: 全局“文档修复操作契约”。
- Produces: 所有非 spec 候选和本工程 spec 零诊断；审计 README 只包含本任务的图形修复。

- [ ] **Step 1: 输出并修复本批次诊断**

Run: `bun run check:diagrams -- docs/external-stubs/contracts docs/status/design-docs-completeness-audit/01-startup-context-model.md docs/status/design-docs-completeness-audit/README.md README.md README.zh-CN.md docs/superpowers/specs/2026-12-02-text-diagram-alignment-design.md`

Expected before repair: 对确有错误的文件退出 1。按全局契约修复；README 英文和中文仓库树若一边变更，另一边同步对应结构。审计 README 只编辑图形行。

- [ ] **Step 2: 验证并确认用户未跟踪文件没有被暂存**

Run: 重新执行 Step 1 的 CLI 命令。

Expected: 退出 0，`Text diagrams: 0 errors in 0 files`。

Run: `git diff --check && git status --short`

Expected: 无 whitespace 错误；三个 upstream-config 未跟踪文件保持原状。

- [ ] **Step 3: 提交本批次，明确排除三个用户未跟踪文件**

```bash
git add -- docs/external-stubs/contracts/bash-prompt-rules.md docs/external-stubs/contracts/computer-use-backends.md docs/external-stubs/contracts/inbound-envelope.md docs/external-stubs/contracts/open-chrome.md docs/external-stubs/contracts/open-runner-v1.md docs/external-stubs/contracts/peer-messaging.md docs/status/design-docs-completeness-audit/01-startup-context-model.md docs/status/design-docs-completeness-audit/README.md README.md README.zh-CN.md docs/superpowers/specs/2026-12-02-text-diagram-alignment-design.md
git diff --cached --name-only
git commit -m "Align remaining Markdown text diagrams" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
```

Expected: 暂存清单不含任何 upstream-config 用户未跟踪文件；没有实际改动的干净路径不会进入提交。

### Task 10: 真实仓库门禁、coverage、CI 与完整验收

**Files:**
- Modify: `tests/textDiagramChecker.test.ts`
- Modify: `docs/architecture/coverage/documentation-system.yaml`
- Modify: `docs/superpowers/specs/2026-11-12-codebase-design-docs-design.md`
- Modify: `docs/superpowers/specs/2026-12-02-text-diagram-alignment-design.md`
- Modify: `.github/workflows/ci.yml`
- Add to final commit: `docs/superpowers/plans/2026-12-02-text-diagram-alignment.md`

**Interfaces:**
- Consumes: `listMarkdownFiles(cwd)`、全部已修复文档、`checkTextDiagram()`。
- Produces: `bun run test` 中的真实仓库零诊断测试、完整 coverage、CI `Check text diagrams` 步骤、已批准工程 spec。

- [ ] **Step 1: 添加真实仓库回归测试**

在测试文件顶部补充：

```ts
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { listMarkdownFiles } from '../scripts/check-text-diagrams.ts'
```

在测试文件末尾添加：

```ts
test('repository Markdown text diagrams have no alignment diagnostics', async () => {
  const repositoryRoot = resolve(import.meta.dir, '..')
  const diagnostics: ReturnType<typeof checkTextDiagram> = []
  for (const path of listMarkdownFiles(repositoryRoot)) {
    diagnostics.push(...checkTextDiagram(path, await readFile(resolve(repositoryRoot, path), 'utf8')))
  }
  expect(diagnostics).toEqual([])
}, 15000)
```

Run: `bun run test tests/textDiagramChecker.test.ts`

Expected: 退出 0；若仍有诊断，按全局修复契约处理并重新运行，不得删除或跳过该测试。

- [ ] **Step 2: 更新 documentation-system coverage**

将 `documentation-system.yaml` 改为：

```yaml
schema_version: 1
spec_id: documentation-system
spec: ../../superpowers/specs/2026-11-12-codebase-design-docs-design.md
status: draft
groups:
  - id: documentation-checker
    kind: script
    section: 4
    summary: Registry, ownership, text-diagram alignment, Git discovery, and CLI
      validation.
    files:
      - scripts/check-design-docs.ts
      - scripts/check-text-diagrams.ts
      - scripts/textDiagramChecker.ts
  - id: documentation-checker-tests
    kind: test
    section: 7
    summary: Schema, ownership, document, text-diagram, CLI, and real-repository
      verification.
    files:
      - tests/designDocsModel.test.ts
      - tests/designDocsOwnership.test.ts
      - tests/designDocs.test.ts
      - tests/designDocsCli.test.ts
      - tests/textDiagramChecker.test.ts
      - tests/textDiagramCli.test.ts
```

- [ ] **Step 3: 更新主责 spec 和工程 spec 状态**

在 `2026-11-12-codebase-design-docs-design.md` 的 `### 4.13 核心对象生命周期` 之后、`## 5.` 之前加入：

```markdown
### 4.14 文本框线图只读校验

`textDiagramChecker.ts` 对无语言标记及 `text`、`txt`、`plaintext`、`ascii` fenced block 建立终端显示列，检查矩形边框、唯一竖直连接和明确树形前缀。其他语言块用于保存源码或测试 fixture，不进入图形检查。`check-text-diagrams.ts` 负责 Git Markdown 发现、读取、稳定诊断和 `0/1/2` 退出码，不写文件。

该校验只证明排版坐标一致，不证明流程语义正确。完整工程决策见 [全仓 Markdown 文本框线图对齐与只读校验设计](2026-12-02-text-diagram-alignment-design.md)。
```

在该 spec 的 `## 7. 代码与测试证据` 列表中加入：

```markdown
- `tests/textDiagramChecker.test.ts`：文本图 fixture 和真实仓库零诊断验证。
- `tests/textDiagramCli.test.ts`：pathspec、只读性、诊断格式和 `0/1/2` 退出码。
```

将 `2026-12-02-text-diagram-alignment-design.md` 的第 2 步候选识别描述明确为：

```markdown
2. **代码块提取**：识别 Markdown 反引号和波浪线 fenced block，保留起始行号和 info；只对无语言标记或 info 为 `text`、`txt`、`plaintext`、`ascii` 的块进行图形候选识别，其他语言块作为普通源码跳过。行内代码不处理，未闭合 fence 只按文本块边界处理，不扩展成通用 Markdown lint。
```

将该工程 spec frontmatter 的 `status: draft` 改为 `status: approved`；用户已经在设计审阅门禁明确批准，不涉及 manifest 状态同步。

- [ ] **Step 4: 接入 CI**

在 `.github/workflows/ci.yml` 的 `Check design docs` 后插入：

```yaml
      - name: Check text diagrams
        run: bun run check:diagrams
```

Run: `bun run check:diagrams`

Expected: 退出 0，`Text diagrams: 0 errors in 0 files`。

- [ ] **Step 5: 运行结构、类型、完整测试和构建**

Run: `bun scripts/check-design-docs.ts`

Expected: 退出 0，`0 errors`；新脚本和测试没有 `UNCOVERED_FILE` 或 `DUPLICATE_FILE`。

Run: `bun run typecheck`

Expected: 退出 0。

Run: `bun run test`

Expected: 退出 0，输出不含 `Failed test files`；不得只看最后一个文件的 pass 数。

Run: `bun run build`

Expected: 退出 0。

- [ ] **Step 6: 人工验收代表图和最终工作区边界**

逐文件打开并检查以下标题附近的终端文本渲染：

- `docs/superpowers/specs/2026-11-12-model-api-design.md`：“调用方与责任边界”。
- `docs/superpowers/specs/2026-11-12-plan-worktree-design.md`：“架构与资源边界图”。
- `docs/superpowers/specs/2026-11-12-computer-use-design.md`：大型嵌套框图。

Expected: 中文行右边框、英文行右边框和竖直连接点在等宽显示下对齐；节点文字和流向未改变。

Run: `git diff --check && git status --short`

Expected: 无 whitespace 错误。最终未提交项只允许三个任务开始前已有的 upstream-config 用户文件；本任务的计划、checker、测试、coverage、CI 和 spec 均已暂存。

- [ ] **Step 7: 提交最终门禁**

```bash
git add -- tests/textDiagramChecker.test.ts docs/architecture/coverage/documentation-system.yaml docs/superpowers/specs/2026-11-12-codebase-design-docs-design.md docs/superpowers/specs/2026-12-02-text-diagram-alignment-design.md .github/workflows/ci.yml docs/superpowers/plans/2026-12-02-text-diagram-alignment.md
git diff --cached --check
git diff --cached --name-only
git commit -m "Add repository text diagram conformance gate" -m "Co-Authored-By: Kimi <noreply@moonshot.cn>"
git status --short
```

Expected: 提交只包含 Step 7 列出的路径；用户既有未提交文件仍未被暂存或提交。

## 实施中确定的规则修正

实际实施以这些修正后的规则为准，早期示例中的简化伪代码不得覆盖它们：

- 矩形顶底边从后向前配对，优先最近且至少一角对齐的候选；无角对齐时使用全局几何距离。汇流线和开放扇出不占用真实框底边，含连接点的真实外框底边仍可配对。
- 每个内容行对全部活动框边界做单调最小代价分配。只有 `│` 是可移动的普通侧边；`├/┤/┼` 仅在已经位于期望边界时作为合法分隔端点。共享同列侧边分组处理。
- 底边诊断通过 `side` 明确实际不同的角。含 Tab 的行只产生 Tab 诊断，不做进一步坐标推断。
- 树组不从带竖线的流程中部启动；混合决策流程跳过树形规则；纯树的空引导可以包含下一行分支列。
- Git exclude pathspec 放在正向 pathspec 之前，避免当前 worktree 中精确文件路径被漏扫。
- 后续用户样例确认还需校验扇出/扇入：过滤活动外框侧边后，扇出箭头对齐子框中心，扇入外端对齐最外子框连接列。无子框时按两个以上空格分隔的文字标签计算中心。修正只在原行内移动字符，不改变框宽或节点文字。
- 一次性 `/tmp` 迁移辅助未入库；所有大型结构残留均逐框人工修复，未把自动 formatter 加入 CLI。
- 在 Agent 模型后端连续返回 `Model not exist` 后，用户选择 Inline Execution；每个任务均直接运行指定测试并提交。
