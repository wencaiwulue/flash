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
    const graphemeWidth = stringWidth(part.segment)
    if (graphemeWidth > 0) cells.set(width, part.segment)
    width += graphemeWidth
  }
  return { ...line, cells, width }
}

export function isTextDiagramBlock(block: FencedBlock): boolean {
  return TEXT_FENCES.has(block.info)
    && block.lines.some(line => DIAGRAM_CHARACTERS.test(line.text))
}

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
  for (const top of [...tops].sort((a, b) => b.index - a.index || b.left - a.left)) {
    const available = bottoms.filter(bottom => bottom.index > top.index && !usedBottoms.has(bottom))
    const aligned = available.filter(candidate => candidate.left === top.left || candidate.right === top.right)
    const nearestIndex = aligned.length > 0 ? Math.min(...aligned.map(candidate => candidate.index)) : -1
    const nearest = aligned.filter(candidate => candidate.index === nearestIndex)
    const bottom = nearest.find(candidate => candidate.left === top.left && candidate.right === top.right)
      ?? nearest[0]
    if (!bottom) {
      diagnostics.push({
        path, line: top.line.number, code: 'UNCLOSED_BOX',
        message: 'box top has no identifiable bottom border',
        expectedColumn: top.right,
      })
      continue
    }
    usedBottoms.add(bottom)
    const interior = lines.slice(top.index + 1, bottom.index)
    const hasSideEvidence = interior.some(line =>
      LEFT_SIDE.has(line.cells.get(top.left) ?? '')
      || RIGHT_SIDE.has(line.cells.get(top.right) ?? ''))
    if (interior.length > 0 && !hasSideEvidence) continue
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
      if (line.text.includes('\t')) continue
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
        .sort((a, b) => Math.abs(a[0] - top.right) - Math.abs(b[0] - top.right) || a[0] - b[0])[0]?.[0]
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
    if (connectorColumns(line).length === 1) {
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

export function checkTextDiagram(path: string, content: string): TextDiagramDiagnostic[] {
  const diagnostics: TextDiagramDiagnostic[] = []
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
    const rectangles = analyzeRectangles(block, path, lines)
    diagnostics.push(...rectangles.diagnostics)
    diagnostics.push(...checkConnectors(path, lines, rectangles.boxes))
    diagnostics.push(...checkTreePrefixes(path, lines, rectangles.boxes))
  }
  return diagnostics
}
