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
