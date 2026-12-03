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
const MARKER = /^<!--\s*text-diagram:\s+(\S+)#([a-z0-9-]+)\s+-->\s*$/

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
