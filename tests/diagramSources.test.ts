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
    '<!-- text-diagram: docs/diagrams/example.mmd#d001 -->',
  )
  expect(marker).toEqual({
    documentPath: 'docs/example.md',
    sourcePath: 'docs/diagrams/example.mmd',
    id: 'd001',
  })
  const marker2 = parseGeneratedMarker(
    'docs/example.md',
    '<!-- text-diagram: docs/diagrams/example.mmd#d002 -->',
  )
  const mapping = buildDiagramMapping(diagrams, [marker, marker2])
  expect(mapping.get('docs/diagrams/example.mmd#d001')?.mermaid).toContain('flowchart TD')
})

test('rejects duplicate IDs, empty diagrams, malformed markers, and missing targets', () => {
  expect(() => parseDiagramSource('x.mmd', '%% @diagram d001\n')).toThrow('empty diagram')
  expect(() => parseDiagramSource('x.mmd', `${source}\n%% @diagram d001\nflowchart LR\nX --> Y`)).toThrow('duplicate diagram id')
  expect(() => parseGeneratedMarker('x.md', '<!-- text-diagram: bad -->')).toThrow('invalid generated marker')
  const marker = parseGeneratedMarker('x.md', '<!-- text-diagram: x.mmd#d001 -->')
  expect(() => buildDiagramMapping([], [marker])).toThrow('missing source')
})
