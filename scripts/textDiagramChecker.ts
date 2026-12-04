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
  | 'FLOATING_EDGE_LABEL'
  | 'MAX_DIAGRAM_WIDTH'

export interface TextDiagramDiagnostic {
  path: string
  line: number
  code: TextDiagramDiagnosticCode
  message: string
  expectedColumn?: number
  actualColumn?: number
  side?: 'left' | 'right'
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
const FANOUT_SPLITS = new Set(['┴', '┼'])
const MIXED_BLOCK_FANOUT_SPLITS = new Set(['┼'])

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

interface ExpectedBoundary {
  box: Box
  side: 'left' | 'right'
  column: number
}

interface BoundaryGroup {
  column: number
  boundaries: ExpectedBoundary[]
}

const SIDE_CHARACTERS = new Set([...LEFT_SIDE, ...RIGHT_SIDE])
const SKIPPED_BOUNDARY_COST = 10_000

function alignBoundaryGroups(groups: BoundaryGroup[], actual: number[]): Array<number | undefined> {
  const rows = groups.length + 1
  const columns = actual.length + 1
  const costs = Array.from({ length: rows }, () => Array<number>(columns).fill(Number.POSITIVE_INFINITY))
  costs[0][0] = 0
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < columns; j++) {
      const cost = costs[i][j]
      if (!Number.isFinite(cost)) continue
      if (i < groups.length && j < actual.length) {
        const candidate = cost + Math.abs(groups[i].column - actual[j])
        costs[i + 1][j + 1] = Math.min(costs[i + 1][j + 1], candidate)
      }
      if (i < groups.length) {
        costs[i + 1][j] = Math.min(costs[i + 1][j], cost + SKIPPED_BOUNDARY_COST)
      }
      if (j < actual.length) {
        costs[i][j + 1] = Math.min(costs[i][j + 1], cost + SKIPPED_BOUNDARY_COST)
      }
    }
  }
  const assigned = Array<number | undefined>(groups.length)
  let i = groups.length
  let j = actual.length
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0
      && costs[i][j] === costs[i - 1][j - 1] + Math.abs(groups[i - 1].column - actual[j - 1])) {
      assigned[i - 1] = actual[j - 1]
      i--
      j--
    } else if (i > 0 && costs[i][j] === costs[i - 1][j] + SKIPPED_BOUNDARY_COST) {
      i--
    } else {
      j--
    }
  }
  return assigned
}

function checkBoxInteriors(
  path: string,
  lines: DisplayLine[],
  boxes: Box[],
): TextDiagramDiagnostic[] {
  const diagnostics: TextDiagramDiagnostic[] = []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (line.text.includes('\t')) continue
    const active = boxes.filter(box => box.top.index < index && index < box.bottom.index)
    if (active.length === 0) continue
    const byColumn = new Map<number, ExpectedBoundary[]>()
    for (const box of active) {
      for (const side of ['left', 'right'] as const) {
        const column = side === 'left' ? box.top.left : box.top.right
        const boundaries = byColumn.get(column) ?? []
        boundaries.push({ box, side, column })
        byColumn.set(column, boundaries)
      }
    }
    const groups = [...byColumn.entries()]
      .map(([column, boundaries]) => ({ column, boundaries }))
      .sort((a, b) => a.column - b.column)
    const actual = [...line.cells.entries()]
      .filter(([column, segment]) => segment === '│' || (SIDE_CHARACTERS.has(segment) && byColumn.has(column)))
      .map(([column]) => column)
      .sort((a, b) => a - b)
    const assigned = alignBoundaryGroups(groups, actual)
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const group = groups[groupIndex]
      const actualColumn = assigned[groupIndex]
      for (const boundary of group.boundaries) {
        if (actualColumn === group.column) continue
        const right = boundary.side === 'right'
        diagnostics.push({
          path,
          line: line.number,
          code: actualColumn !== undefined && right ? 'BOX_ROW_WIDTH' : 'BOX_SIDE_MISMATCH',
          message: actualColumn === undefined
            ? `${boundary.side} box side is missing`
            : `${boundary.side} box side is at the wrong display cell`,
          expectedColumn: group.column,
          actualColumn,
        })
      }
    }
  }
  return diagnostics
}

function isFanoutTop(
  top: Border,
  lines: DisplayLine[],
  splits: ReadonlySet<string> = FANOUT_SPLITS,
): boolean {
  const hasSplit = [...top.line.cells.entries()].some(([column, segment]) =>
    column > top.left && column < top.right && splits.has(segment))
  return hasSplit && connectorColumns(lines[top.index + 1] ?? { number: 0, text: '', cells: new Map(), width: 0 }).length > 1
}

function isMergeBottom(bottom: Border): boolean {
  return [...bottom.line.cells.entries()].some(([column, segment]) =>
    column > bottom.left && column < bottom.right && (segment === '┴' || segment === '┼'))
}

function analyzeRectangles(
  block: FencedBlock,
  path: string,
  lines = block.lines.map(toDisplayLine),
): RectangleAnalysis {
  const tops = lines.flatMap((line, index) => findBorders(line, index, '┌', '┐'))
  const bottoms = lines.flatMap((line, index) => findBorders(line, index, '└', '┘'))
    .filter(bottom => !isMergeBottom(bottom) || tops.some(top => top.index < bottom.index
      && top.left === bottom.left))
  const fanoutTops = new Set(tops.filter(top => isFanoutTop(top, lines)))
  const usedBottoms = new Set<Border>()
  const boxes: Box[] = []
  const diagnostics: TextDiagramDiagnostic[] = []
  for (const top of [...tops].filter(top => !fanoutTops.has(top))
    .sort((a, b) => b.index - a.index || b.left - a.left)) {
    const available = bottoms.filter(bottom => bottom.index > top.index && !usedBottoms.has(bottom))
    const aligned = available.filter(candidate => candidate.left === top.left || candidate.right === top.right)
    const nearestIndex = aligned.length > 0 ? Math.min(...aligned.map(candidate => candidate.index)) : -1
    const nearest = aligned.length > 0
      ? aligned.filter(candidate => candidate.index === nearestIndex)
      : available
    const bottom = nearest.find(candidate => candidate.left === top.left && candidate.right === top.right)
      ?? nearest.sort((a, b) =>
        Math.abs(a.left - top.left) + Math.abs(a.right - top.right)
        - Math.abs(b.left - top.left) - Math.abs(b.right - top.right))[0]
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
      [...line.cells.values()].some(segment => SIDE_CHARACTERS.has(segment)))
    if (interior.length > 0 && !hasSideEvidence) continue
    boxes.push({ top, bottom })
    if (bottom.left !== top.left || bottom.right !== top.right) {
      const side = bottom.left !== top.left ? 'left' : 'right'
      diagnostics.push({
        path, line: bottom.line.number, code: 'BOX_WIDTH_MISMATCH',
        message: 'bottom corners do not match top corners',
        side,
        expectedColumn: side === 'left' ? top.left : top.right,
        actualColumn: side === 'left' ? bottom.left : bottom.right,
      })
    }
  }
  diagnostics.push(...checkBoxInteriors(path, lines, boxes))
  return { boxes, diagnostics }
}

function connectorColumns(line: DisplayLine): number[] {
  const entries = [...line.cells.entries()]
    .filter(([, segment]) => segment !== ' ')
  if (entries.length === 0 || entries.some(([, segment]) => !'│▼▲↓↑'.includes(segment))) return []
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

function textLabelCenters(line: DisplayLine): number[] {
  return [...line.text.matchAll(/[^\s│]+(?: [^\s│]+)*/g)].map(match => {
    const start = stringWidth(line.text.slice(0, match.index))
    const end = start + stringWidth(match[0]) - 1
    return Math.round((start + end) / 2)
  })
}

function checkFanoutConnections(path: string, lines: DisplayLine[], boxes: Box[]): TextDiagramDiagnostic[] {
  const diagnostics: TextDiagramDiagnostic[] = []
  // In blocks that contain closed rectangles, a `┴` inside a `┌─┐` top is an
  // edge merging into the box from above, not a fan-out split; only a `┼`
  // (pass-through junction) may split there. Rectangle-free blocks keep
  // treating both `┴` and `┼` as open fan-out splits.
  const splits = boxes.length > 0 ? MIXED_BLOCK_FANOUT_SPLITS : FANOUT_SPLITS
  const connectorsOutsideBoxSides = (lineIndex: number): number[] => {
    const sideColumns = boxes
      .filter(box => box.top.index < lineIndex && lineIndex < box.bottom.index)
      .flatMap(box => [box.top.left, box.top.right])
    return connectorColumns(lines[lineIndex]).filter(column => !sideColumns.includes(column))
  }
  for (let index = 0; index < lines.length; index++) {
    const tops = findBorders(lines[index], index, '┌', '┐')
      .filter(top => isFanoutTop(top, lines, splits))
    for (const top of tops) {
      const arrowIndex = top.index + 1
      const childIndex = top.index + 2
      if (childIndex >= lines.length) continue
      const arrows = connectorsOutsideBoxSides(arrowIndex)
      const children = findBorders(lines[childIndex], childIndex, '┌', '┐')
      const centers = children.length > 0
        ? children.map(child => Math.round((child.left + child.right) / 2))
        : textLabelCenters(lines[childIndex])
      if (arrows.length < 2 || arrows.length !== centers.length) continue
      for (let child = 0; child < centers.length; child++) {
        const expectedColumn = centers[child]
        const actualColumn = arrows[child]
        if (actualColumn === expectedColumn) continue
        diagnostics.push({
          path, line: lines[arrowIndex].number, code: 'CONNECTOR_COLUMN_MISMATCH',
          message: children.length > 0
            ? 'fan-out arrow does not meet child box center'
            : 'fan-out arrow does not meet child label center',
          expectedColumn, actualColumn,
        })
      }
    }

    if (index < 2) continue
    const merges = findBorders(lines[index], index, '└', '┘')
      .filter(bottom => isMergeBottom(bottom) || borderPoints(bottom, new Set(['┬'])).length > 0)
    for (const merge of merges) {
      const connectors = connectorsOutsideBoxSides(index - 1)
      if (connectors.length < 2) continue
      const childBottoms = findBorders(lines[index - 2], index - 2, '└', '┘')
      const childPoints = childBottoms.flatMap(bottom => borderPoints(bottom, new Set(['┬'])))
        .sort((a, b) => a - b)
      if (childPoints.length !== connectors.length
        || childPoints.some((column, point) => column !== connectors[point])) continue
      for (const side of ['left', 'right'] as const) {
        const expectedColumn = side === 'left' ? connectors[0] : connectors[connectors.length - 1]
        const actualColumn = side === 'left' ? merge.left : merge.right
        if (actualColumn === expectedColumn) continue
        diagnostics.push({
          path, line: lines[index].number, code: 'CONNECTOR_COLUMN_MISMATCH',
          message: `fan-in ${side} endpoint does not meet outermost child connector`,
          expectedColumn, actualColumn,
        })
      }
    }
  }
  return diagnostics
}

function checkTreePrefixes(
  path: string,
  lines: DisplayLine[],
  boxes: Box[],
): TextDiagramDiagnostic[] {
  if (lines.some(line => /[▼↓↑→►]/.test(line.text) || /[├└]─>/.test(line.text))) return []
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
      (segment === '├' || segment === '└') && line.cells.get(column + 1) === '─'
      && line.cells.get(column + 2) !== '─')
    const leadingPrefixEnd = entries.find(([, segment]) => segment !== ' ' && segment !== '│')?.[0] ?? line.width
    const prefixEnd = branch?.[0] ?? leadingPrefixEnd
    const prefix = entries.filter(([column]) => column < prefixEnd)
    const validPrefix = prefix.every(([, segment]) => segment === ' ' || segment === '│')
    const verticals = prefix.filter(([, segment]) => segment === '│').map(([column]) => column)
    if (connectorColumns(line).length > 0) {
      const nextLine = lines[index + 1]
      const nextBranch = nextLine && [...nextLine.cells.entries()].find(([column, segment]) =>
        (segment === '├' || segment === '└') && nextLine.cells.get(column + 1) === '─'
        && nextLine.cells.get(column + 2) !== '─')
      const allowed = nextBranch ? [...openAncestors, nextBranch[0]] : openAncestors
      if (active && verticals.every(column => allowed.includes(column))) continue
      openAncestors = []
      active = false
      continue
    }
    if ((branch && !active && verticals.length > 0)
      || !validPrefix || (!branch && !active)) {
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
    diagnostics.push(...checkFanoutConnections(path, lines, rectangles.boxes))
    diagnostics.push(...checkTreePrefixes(path, lines, rectangles.boxes))
    diagnostics.push(...checkFloatingLabels(path, lines, rectangles.boxes))
    diagnostics.push(...checkDiagramWidth(path, lines))
  }
  return diagnostics
}

// 生成式流程图（含 ▼ 等流向箭头）中，除框线和连线外的文本必须落在某个框内部；
// 否则就是渲染出来的悬浮边标签，视觉上与连线错位。
// 手绘图的“箭头指向纯文本标签”是合法形态，因此只报告：
// (a) 混在框线/连线同一行的文本，或 (b) 上下相邻行在同一列都有连线结构的文本。
const FLOW_ARROW = /[▼▲◄►]/
const STRUCTURE_OR_SPACE = /[\s┌┐└┘├┤┬┴┼│─▼▲◄►←→↓↑]/

function hasStructureNear(line: DisplayLine | undefined, start: number, end: number): boolean {
  if (!line) return false
  return [...line.cells.entries()].some(([column, segment]) =>
    column >= start - 1 && column <= end + 1 && segment.trim() !== '')
}

export function checkFloatingLabels(
  path: string,
  lines: DisplayLine[],
  boxes: Box[],
): TextDiagramDiagnostic[] {
  if (boxes.length === 0) return []
  if (!lines.some(line => FLOW_ARROW.test(line.text))) return []
  const diagnostics: TextDiagramDiagnostic[] = []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (!line.text.trim() || line.text.includes('\t')) continue
    if (diagnostics.some(diagnostic => diagnostic.line === line.number)) continue
    let runStart: number | undefined
    let runEnd = 0
    let rowHasStructure = false
    let reported = false
    const flush = () => {
      if (runStart === undefined) return
      const inside = boxes.some(box =>
        box.top.index < index && index < box.bottom.index
        && runStart! > box.top.left && runEnd < box.top.right)
      const previous = previousNonBlank(lines, index)
      const next = nextNonBlank(lines, index)
      const midRoute = hasStructureNear(previous, runStart, runEnd)
        && hasStructureNear(next, runStart, runEnd)
      if (!inside && !reported && (rowHasStructure || midRoute)) {
        reported = true
        diagnostics.push({
          path, line: line.number, code: 'FLOATING_EDGE_LABEL',
          message: 'flow diagram text is outside every box (floating edge label)',
        })
      }
      runStart = undefined
    }
    for (const [column, segment] of [...line.cells.entries()].sort((a, b) => a[0] - b[0])) {
      const isText = !STRUCTURE_OR_SPACE.test(segment)
      if (isText && runStart === undefined) {
        runStart = column
        runEnd = column + stringWidth(segment) - 1
      } else if (isText) {
        runEnd = column + stringWidth(segment) - 1
      } else {
        if (segment.trim() !== '') rowHasStructure = true
        flush()
      }
    }
    flush()
  }
  return diagnostics
}

function previousNonBlank(lines: DisplayLine[], index: number): DisplayLine | undefined {
  for (let i = index - 1; i >= 0; i--) {
    if (lines[i].text.trim()) return lines[i]
  }
  return undefined
}

function nextNonBlank(lines: DisplayLine[], index: number): DisplayLine | undefined {
  for (let i = index + 1; i < lines.length; i++) {
    if (lines[i].text.trim()) return lines[i]
  }
  return undefined
}

// 文本图整体显示宽度上限：超宽图在终端会折行，失去对齐意义。
export const MAX_DIAGRAM_WIDTH = 400

export function checkDiagramWidth(
  path: string,
  lines: DisplayLine[],
): TextDiagramDiagnostic[] {
  let widest: DisplayLine | undefined
  let width = 0
  for (const line of lines) {
    const lineWidth = stringWidth(line.text.replace(/\s+$/, ''))
    if (lineWidth > width) {
      width = lineWidth
      widest = line
    }
  }
  if (!widest || width <= MAX_DIAGRAM_WIDTH) return []
  return [{
    path, line: widest.number, code: 'MAX_DIAGRAM_WIDTH',
    message: `diagram line is ${width} display cells wide (limit ${MAX_DIAGRAM_WIDTH})`,
    actualColumn: width,
  }]
}
