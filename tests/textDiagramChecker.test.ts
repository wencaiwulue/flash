import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { listMarkdownFiles } from '../scripts/check-text-diagrams.ts'
import {
  checkTextDiagram,
  extractFencedBlocks,
  toDisplayLine,
} from '../scripts/textDiagramChecker.ts'

function arrowsAt(columns: number[]): string {
  let line = ''
  for (const column of columns) line += ' '.repeat(column - line.length) + '▼'
  return line
}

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

test('pairs a malformed box with its nearest bottom instead of stealing a later exact bottom', () => {
  const source = [
    '┌────┐',
    '│ a  │',
    '└───┘',
    '',
    '┌────┐',
    '│ b  │',
    '└────┘',
  ].join('\n')
  const diagnostics = checkTextDiagram('nearest.md', `\`\`\`text\n${source}\n\`\`\`\n`)
  expect(diagnostics).toEqual([
    expect.objectContaining({ line: 4, code: 'BOX_WIDTH_MISMATCH' }),
  ])
})

test('attributes a shifted nested right border to the nearest vertical bar', () => {
  const source = [
    '┌────┐',
    '│ ok│   │',
    '└────┘',
  ].join('\n')
  expect(checkTextDiagram('nested.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({
      code: 'BOX_ROW_WIDTH', expectedColumn: 5, actualColumn: 4,
    }),
  ])
})

test('assigns nested right borders monotonically instead of letting a parent reuse a child bar', () => {
  const source = [
    '┌────┐',
    '│ ┌─┐│',
    '│ │ x│  │',
    '│ └─┘│',
    '└────┘',
  ].join('\n')
  const diagnostics = checkTextDiagram('nested-owner.md', `\`\`\`text\n${source}\n\`\`\`\n`)
  expect(diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'BOX_ROW_WIDTH', expectedColumn: 4, actualColumn: 5 }),
    expect.objectContaining({ code: 'BOX_ROW_WIDTH', expectedColumn: 5, actualColumn: 8 }),
  ]))
  expect(diagnostics).toHaveLength(2)
})

test('checks unique vertical connectors between box borders', () => {
  const valid = [
    '┌───┐', '│ a │', '└─┬─┘', '  │', '┌─▼─┐', '│ b │', '└───┘',
  ].join('\n')
  const invalid = valid.replace('\n  │\n', '\n │\n')
  expect(checkTextDiagram('connector.md', `\`\`\`text\n${valid}\n\`\`\`\n`)).toEqual([])
  expect(checkTextDiagram('connector.md', `\`\`\`text\n${invalid}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ code: 'CONNECTOR_COLUMN_MISMATCH', line: 5 }),
    expect.objectContaining({ code: 'UNANCHORED_ARROW', line: 6 }),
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

test('resets tree state when the main flow continues after a closed tree', () => {
  const source = [
    'root',
    '├─ a',
    '└─ b',
    '    │',
    '    ▼',
    'next',
  ].join('\n')
  expect(checkTextDiagram('flow.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})

test('accepts a fan-out bordered by corners but without vertical box sides', () => {
  const source = [
    '          ┌───────┼────────┐',
    arrowsAt([10, 19, 31]),
    '        SPEC     PLAN    INDEX + JSON',
    '          └───────┼────────┘',
  ].join('\n')
  expect(checkTextDiagram('fanout.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
  const openFanout = [
    '          ┌───────┴────────┐',
    arrowsAt([10, 29]),
    '        SPEC               PLAN',
  ].join('\n')
  expect(checkTextDiagram('fanout.md', `\`\`\`text\n${openFanout}\n\`\`\`\n`)).toEqual([])
})

test('pairs a real box whose bottom corners are both shifted', () => {
  const source = [
    '┌───┐',
    '│ a │',
    '  └───┘',
  ].join('\n')
  expect(checkTextDiagram('shifted.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ line: 4, code: 'BOX_WIDTH_MISMATCH' }),
  ])
})

test('does not treat horizontal flow branches or Unicode down arrows as trees', () => {
  const source = [
    '              │ 启用                    │ 禁用',
    '              │                         └───────────┐',
    '              ▼                                     ▼',
    '   ┌────┴────┐',
    arrowsAt([7, 21]),
    ' dist/main.js  dist/sdk.mjs',
  ].join('\n')
  expect(checkTextDiagram('flow-branches.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})

test('keeps staggered side-by-side boxes with their own bottoms', () => {
  const source = [
    '                      ▼              ┌─────────────────┐',
    '             ┌─────────────────┐     │ 返回结果        │',
    '             │ 设置状态为killed│     └─────────────────┘',
    '             └─────────────────┘',
  ].join('\n')
  expect(checkTextDiagram('staggered.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})

test('keeps a matching outer bottom that contains a connector junction', () => {
  const source = ['┌────┐', '│ a  │', '└──┼─┘'].join('\n')
  expect(checkTextDiagram('junction.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
  const wider = ['┌────┐', '│ a  │', '└──┼──┘'].join('\n')
  expect(checkTextDiagram('junction.md', `\`\`\`text\n${wider}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ code: 'BOX_WIDTH_MISMATCH' }),
  ])
})

test('does not start a tree group in the middle of a vertical flow', () => {
  const source = [
    '│  ├─ flow branch',
    '│  │  continuation without a tree root',
  ].join('\n')
  expect(checkTextDiagram('no-root.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})

test('skips tree checks in mixed decision flows', () => {
  const source = [
    '          ├─► is valid JSON? ────┬─── Yes → Zod validate HookOutput',
    '          │                       │           │',
    '          │                       │           ├─ success → merge',
    '          │                       │           └─ fail → treat as plain text',
    '          │                       │',
    '          │                       └─── No → treat as plain text',
    '          ▼',
  ].join('\n')
  expect(checkTextDiagram('decision.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})

test('allows blank tree guides that anticipate the next child branch', () => {
  const source = [
    '        ├─ 创建 connection generation',
    '        │       │',
    '        │       └─ MCP 请求 context',
    '        │              │',
    '        │              ├─ chromium.launch()',
  ].join('\n')
  expect(checkTextDiagram('future-guides.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})

test('reports the left corner when it is the differing bottom corner', () => {
  const source = ['  ┌───┐', '  │ a │', '└───┘'].join('\n')
  expect(checkTextDiagram('left-corner.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({
      code: 'BOX_WIDTH_MISMATCH', side: 'left', expectedColumn: 2, actualColumn: 0,
    }),
  ])
})

test('does not reserve a later real box bottom for an open fan-out', () => {
  const source = [
    '┌──┴─┐',
    '│    │',
    '┌────┐',
    '│ x  │',
    '└────┘',
  ].join('\n')
  expect(checkTextDiagram('fanout-reservation.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})

test('uses geometric distance when neither corner aligns for a side-by-side bottom', () => {
  const source = [
    '┌────┐   ┌───────┐',
    '└────┘   │ a     │',
    '          └─────┘',
  ].join('\n')
  expect(checkTextDiagram('geometric.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ side: 'left', expectedColumn: 9, actualColumn: 10 }),
  ])
})

test('checks fan-out arrows against child box centers', () => {
  const valid = [
    '┌─────────────────────────────────────────────────────────────────┐',
    '│     ┌─────┼──────┐                                              │',
    '│      ▼           ▼                                              │',
    '│ ┌─────────┐ ┌─────────┐                                         │',
    '│ │CLI 入口 │ │SDK 入口 │  cli.tsx, agentSdkTypes.ts              │',
    '│ └────┬────┘ └────┬────┘                                         │',
    '│      │           │                                              │',
    '│      └─────┬─────┘                                              │',
    '│            ▼                                                    │',
    '└─────────────────────────────────────────────────────────────────┘',
  ].join('\n')
  expect(checkTextDiagram('fanout-valid.md', `\`\`\`text\n${valid}\n\`\`\`\n`)).toEqual([])
  const invalidLines = valid.split('\n')
  const arrow = [...invalidLines[2]]
  arrow[19] = ' '
  arrow[18] = '▼'
  invalidLines[2] = arrow.join('')
  const invalid = invalidLines.join('\n')
  expect(checkTextDiagram('fanout-invalid.md', `\`\`\`text\n${invalid}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({
      code: 'CONNECTOR_COLUMN_MISMATCH', line: 4, expectedColumn: 19, actualColumn: 18,
    }),
  ])
})

test('checks fan-in endpoints against the outermost child connectors', () => {
  const invalidLines = [
    '┌─────────────────────────────────────────────────────────────────┐',
    '│     ┌─────┴──────┐                                              │',
    '│      ▼           ▼                                              │',
    '│ ┌─────────┐ ┌─────────┐                                         │',
    '│ │CLI 入口 │ │SDK 入口 │  cli.tsx, agentSdkTypes.ts              │',
    '│ └────┬────┘ └────┬────┘                                         │',
    '│      │           │                                              │',
    '│      └─────┬─────┘                                              │',
    '│            ▼                                                    │',
    '└─────────────────────────────────────────────────────────────────┘',
  ]
  const source = invalidLines.map((line, index) => {
    if (index !== 7) return line
    const merge = [...line]
    merge[19] = '─'
    merge[18] = '┘'
    return merge.join('')
  }).join('\n')
  expect(checkTextDiagram('fanin-invalid.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({
      code: 'CONNECTOR_COLUMN_MISMATCH', line: 9, expectedColumn: 19, actualColumn: 18,
    }),
  ])
})

test('checks fan-out arrows against text label centers when there are no child boxes', () => {
  const source = [
    '          ┌───────┼────────┐',
    '          ▼       ▼        ▼',
    '        SPEC     PLAN    INDEX + JSON',
    '          └───────┼────────┘',
  ].join('\n')
  const valid = source.replace(
    '          ▼       ▼        ▼',
    arrowsAt([10, 19, 31]),
  )
  expect(checkTextDiagram('labels-valid.md', `\`\`\`text\n${valid}\n\`\`\`\n`)).toEqual([])
  expect(checkTextDiagram('labels.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ expectedColumn: 19, actualColumn: 18 }),
    expect.objectContaining({ expectedColumn: 31, actualColumn: 27 }),
  ])
})

test('treats a merge junction on a box top as an inbound edge in blocks with boxes', () => {
  const source = [
    '┌─┐',
    '│ │',
    '└─┘',
    '┌─┴─┐',
    '▼ ▼',
    'left  right',
  ].join('\n')
  expect(checkTextDiagram('mixed-labels.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})

test('does not fan out from a merge junction on a nested box top', () => {
  const source = [
    '┌────────────────────────────────────┐',
    '│        ┌─────┴─────┐               │',
    '│        │           │         │     │',
    '│      await      activeSpawn   misc │',
    '│        └───────────┘               │',
    '└────────────────────────────────────┘',
  ].join('\n')
  expect(checkTextDiagram('nested-merge.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([])
})

test('still checks open ┴ fan-outs in blocks without rectangles', () => {
  const source = [
    '          ┌───────┴────────┐',
    arrowsAt([10, 27]),
    '        SPEC               PLAN',
  ].join('\n')
  expect(checkTextDiagram('open-fanout.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ code: 'CONNECTOR_COLUMN_MISMATCH', expectedColumn: 29, actualColumn: 27 }),
  ])
})

test('repository Markdown text diagrams have no alignment diagnostics', async () => {
  const repositoryRoot = resolve(import.meta.dir, '..')
  const diagnostics: ReturnType<typeof checkTextDiagram> = []
  for (const path of listMarkdownFiles(repositoryRoot)) {
    diagnostics.push(...checkTextDiagram(path, await readFile(resolve(repositoryRoot, path), 'utf8')))
  }
  expect(diagnostics).toEqual([])
}, 15000)

test('does not assign a horizontal junction as a movable parent side', () => {
  const source = [
    '┌───────┐',
    '│ ┌──┐  │',
    '│ │ x││┼',
    '│ └──┘  │',
    '└───────┘',
  ].join('\n')
  expect(checkTextDiagram('junction-owner.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ code: 'BOX_ROW_WIDTH', expectedColumn: 8, actualColumn: 6 }),
  ])
})

test('flags diagrams wider than the display-cell limit', () => {
  const wide = `┌${'─'.repeat(420)}┐\n│${' '.repeat(420)}│\n└${'─'.repeat(420)}┘`
  expect(checkTextDiagram('too-wide.md', `\`\`\`text\n${wide}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ code: 'MAX_DIAGRAM_WIDTH', actualColumn: 422 }),
  ])
  const narrow = `┌${'─'.repeat(60)}┐\n│${' '.repeat(60)}│\n└${'─'.repeat(60)}┘`
  expect(checkTextDiagram('narrow.md', `\`\`\`text\n${narrow}\n\`\`\`\n`)).toEqual([])
})

test('flags box-bound arrows whose fan-out row does not reach them', () => {
  const source = [
    '┌────────┐',
    '│ parent │',
    '└───┬────┘',
    '    │',
    '┌─┬─┴──┐',
    '  ▼        ▼',
    '┌───┐    ┌───┐',
    '│ a │    │ b │',
    '└───┘    └───┘',
  ].join('\n')
  expect(checkTextDiagram('floating-arrow.md', `\`\`\`text\n${source}\n\`\`\`\n`)).toEqual([
    expect.objectContaining({ code: 'UNANCHORED_ARROW', line: 7, expectedColumn: 11 }),
  ])
})

test('accepts arrows anchored to junctions, annotated arrows, and separator arrows', () => {
  const anchored = [
    '┌────────┐',
    '│ parent │',
    '└───┬────┘',
    '    │',
    '┌─┬─┴──────┐',
    '  ▼        ▼',
    '┌───┐    ┌───┐',
    '│ a │    │ b │',
    '└───┘    └───┘',
  ].join('\n')
  expect(checkTextDiagram('anchored.md', `\`\`\`text\n${anchored}\n\`\`\`\n`)).toEqual([])
  const annotated = [
    '┌──────┐',
    '│ sync │',
    '└──┬───┘',
    '   ▼ (100ms 后触发)',
    'flush()',
  ].join('\n')
  expect(checkTextDiagram('annotated.md', `\`\`\`text\n${annotated}\n\`\`\`\n`)).toEqual([])
  const separator = [
    '┌──────┐',
    '│ sync │',
    '└──────┘',
    '▼',
    'flush()',
    '├─ 步骤一',
    '└─ 步骤二',
  ].join('\n')
  expect(checkTextDiagram('separator.md', `\`\`\`text\n${separator}\n\`\`\`\n`)).toEqual([])
  const entry = [
    '                      ▼              ┌─────────────────┐',
    '             ┌─────────────────┐     │ result          │',
    '             │ killed          │     └─────────────────┘',
    '             └─────────────────┘',
  ].join('\n')
  expect(checkTextDiagram('entry.md', `\`\`\`text\n${entry}\n\`\`\`\n`)).toEqual([])
})
