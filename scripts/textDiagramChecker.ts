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
