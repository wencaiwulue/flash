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
    diagnostics.push(...analyzeRectangles(block, path, lines).diagnostics)
  }
  return diagnostics
}
