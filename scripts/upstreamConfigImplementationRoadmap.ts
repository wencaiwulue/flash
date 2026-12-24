import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse, stringify } from 'yaml'

export const WORK_PACKAGES = ['WP1', 'WP2', 'WP3', 'WP4', 'WP5', 'WP6', 'WP7', 'WP8'] as const
export type WorkPackage = typeof WORK_PACKAGES[number]
export type Capability = 'present' | 'partial' | 'missing'
export type ExternalEvidence = 'none' | 'offline' | 'live-required'

export const WORK_PACKAGE_SPECS: Record<WorkPackage, string> = {
  WP1: 'upstream-settings-runtime',
  WP2: 'upstream-query-hooks',
  WP3: 'upstream-model-provider-auth',
  WP4: 'upstream-security-execution',
  WP5: 'upstream-code-mode-workflows',
  WP6: 'upstream-mcp-plugin-skill',
  WP7: 'upstream-remote-integrations',
  WP8: 'upstream-terminal-platform-operations',
}

export const WP2D_INTEGRATION_HOOK_IDS = [
  'hook:ConfigChange',
  'hook:CwdChanged',
  'hook:DirectoryAdded',
  'hook:FileChanged',
  'hook:InstructionsLoaded',
  'hook:SubagentStart',
  'hook:SubagentStop',
  'hook:TaskCreated',
  'hook:TaskCompleted',
  'hook:TeammateIdle',
  'hook:Elicitation',
  'hook:ElicitationResult',
  'hook:WorktreeCreate',
  'hook:WorktreeRemove',
] as const

const ROADMAP_SPEC_OVERRIDES: Record<string, string> = Object.fromEntries(
  WP2D_INTEGRATION_HOOK_IDS.map(id => [id, 'upstream-integration-hooks']),
)

export type RoadmapEntry = {
  id: string
  workPackage: WorkPackage
  capability: Capability
  consumers: string[]
  acceptanceScenarios: string[]
  externalEvidence: ExternalEvidence
  owningSpec: string
}

export type AuditedRoadmapEntry = RoadmapEntry & { fragment: WorkPackage }
export type RoadmapEntryInput = RoadmapEntry & { fragment?: WorkPackage }
export type MatrixEntry = { id: string; status: string }
export type CompatibilityMatrix = {
  schemaVersion: 1
  baseline: string
  entries: MatrixEntry[]
}
export type RoadmapDiagnostic = { code: string; message: string }
export type ValidateOptions = {
  requireComplete?: boolean
  expectedCount?: number
  repoRoot?: string
  originalGapIds: string[]
}

export function loadCompatibilityMatrix(fixtureDir: string): CompatibilityMatrix {
  const value = parse(readFileSync(join(fixtureDir, 'compatibility.yaml'), 'utf8'))
  if (!value || value.schemaVersion !== 1 || typeof value.baseline !== 'string' || !Array.isArray(value.entries)) {
    throw new Error('Invalid compatibility matrix envelope')
  }
  for (const [index, entry] of value.entries.entries()) {
    if (
      !entry || typeof entry !== 'object' ||
      typeof entry.id !== 'string' || entry.id === '' ||
      typeof entry.status !== 'string' || entry.status === ''
    ) {
      throw new Error(`Invalid compatibility matrix entry at index ${index}`)
    }
  }
  return value as CompatibilityMatrix
}

export function loadRoadmapFragments(fixtureDir: string): AuditedRoadmapEntry[] {
  const auditDir = join(fixtureDir, 'roadmap-audits')
  if (!existsSync(auditDir)) return []
  const files = readdirSync(auditDir).filter(file => /^WP[1-8]\.yaml$/.test(file)).sort()
  return files.flatMap(file => {
    const fragment = file.slice(0, 3) as WorkPackage
    const value = parse(readFileSync(join(auditDir, file), 'utf8'))
    if (!value || !Array.isArray(value.entries)) {
      throw new Error(`Invalid roadmap fragment: ${file}`)
    }
    return value.entries.map((entry: Partial<RoadmapEntry> | null, index: number) => {
      if (
        !entry || typeof entry !== 'object' ||
        typeof entry.id !== 'string' || entry.id === '' ||
        typeof entry.workPackage !== 'string' ||
        !WORK_PACKAGES.includes(entry.workPackage as WorkPackage) ||
        typeof entry.capability !== 'string' ||
        !['present', 'partial', 'missing'].includes(entry.capability) ||
        !Array.isArray(entry.consumers) || !entry.consumers.every(value => typeof value === 'string') ||
        !Array.isArray(entry.acceptanceScenarios) || !entry.acceptanceScenarios.every(value => typeof value === 'string') ||
        typeof entry.externalEvidence !== 'string' ||
        !['none', 'offline', 'live-required'].includes(entry.externalEvidence) ||
        typeof entry.owningSpec !== 'string'
      ) {
        throw new Error(`Invalid roadmap entry ${file} entries[${index}]`)
      }
      return { ...(entry as RoadmapEntry), fragment }
    })
  })
}

export function loadOriginalGapIds(
  fixtureDir: string,
  matrix: CompatibilityMatrix,
): string[] {
  const path = join(fixtureDir, 'implementation-roadmap.origin.json')
  if (existsSync(path)) {
    const existing = parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(existing?.originalGapIds) || !existing.originalGapIds.every((id: unknown) => typeof id === 'string')) {
      throw new Error('implementation-roadmap.origin.json has an invalid originalGapIds array')
    }
    return [...existing.originalGapIds].sort()
  }
  return matrix.entries
    .filter(entry => entry.status === 'ignored-by-design')
    .map(entry => entry.id)
    .sort()
}

function implementationRoadmapObject(
  entries: RoadmapEntryInput[],
  originalGapIds: string[],
) {
  return {
    schemaVersion: 1 as const,
    baseline: '2.1.311',
    originalGapIds: [...originalGapIds].sort(),
    entries: entries
      .map(({ fragment, ...entry }) => {
        void fragment
        return entry
      })
      .sort((left, right) => left.id.localeCompare(right.id)),
  }
}

export function writeImplementationRoadmap(
  fixtureDir: string,
  entries: RoadmapEntryInput[],
  originalGapIds: string[],
): void {
  const originPath = join(fixtureDir, 'implementation-roadmap.origin.json')
  if (existsSync(originPath)) {
    const frozen = loadOriginalGapIds(fixtureDir, { schemaVersion: 1, baseline: '2.1.311', entries: [] })
    if (!isDeepStrictEqual(frozen, [...originalGapIds].sort())) {
      throw new Error('originalGapIds differ from implementation-roadmap.origin.json')
    }
  } else {
    writeFileSync(originPath, `${JSON.stringify({
      baseline: '2.1.311',
      originalGapIds: [...originalGapIds].sort(),
    }, null, 2)}\n`)
  }
  writeFileSync(
    join(fixtureDir, 'implementation-roadmap.yaml'),
    stringify(implementationRoadmapObject(entries, originalGapIds), { lineWidth: 0 }),
  )
}

export function validatePersistedRoadmap(
  fixtureDir: string,
  entries: RoadmapEntryInput[],
  originalGapIds: string[],
): RoadmapDiagnostic[] {
  const path = join(fixtureDir, 'implementation-roadmap.yaml')
  if (!existsSync(path)) {
    return [{ code: 'missing-roadmap-artifact', message: 'implementation-roadmap.yaml is missing' }]
  }
  const actual = parse(readFileSync(path, 'utf8'))
  const expected = implementationRoadmapObject(entries, originalGapIds)
  const diagnostics: RoadmapDiagnostic[] = []
  if (actual?.schemaVersion !== 1 || actual?.baseline !== '2.1.311') {
    diagnostics.push({ code: 'invalid-roadmap-artifact', message: 'Generated roadmap envelope is stale' })
  }
  if (!isDeepStrictEqual(actual?.originalGapIds, expected.originalGapIds)) {
    diagnostics.push({ code: 'stale-original-gap-ids', message: 'Generated originalGapIds differ from the frozen baseline' })
  }
  if (!isDeepStrictEqual(actual?.entries, expected.entries)) {
    diagnostics.push({ code: 'stale-roadmap-artifact', message: 'Generated roadmap entries differ from audited fragments' })
  }
  return diagnostics
}

function isRepositoryFile(repoRoot: string, consumer: string): boolean {
  if (consumer.trim() === '' || isAbsolute(consumer)) return false
  const root = resolve(repoRoot)
  const absolute = resolve(root, consumer)
  const rel = relative(root, absolute)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  try {
    const realRoot = realpathSync(root)
    const realConsumer = realpathSync(absolute)
    const realRelative = relative(realRoot, realConsumer)
    if (realRelative === '..' || realRelative.startsWith(`..${sep}`) || isAbsolute(realRelative)) {
      return false
    }
    return statSync(realConsumer).isFile()
  } catch {
    return false
  }
}

export function validateRoadmap(
  matrix: CompatibilityMatrix,
  entries: RoadmapEntryInput[],
  options: ValidateOptions,
): RoadmapDiagnostic[] {
  const diagnostics: RoadmapDiagnostic[] = []
  if (!Array.isArray(options.originalGapIds)) {
    throw new Error('originalGapIds is required; load the frozen baseline explicitly')
  }
  const add = (code: string, message: string) => diagnostics.push({ code, message })
  const matrixById = new Map(matrix.entries.map(entry => [entry.id, entry]))
  const seen = new Set<string>()
  const expectedCount = options.expectedCount ?? 620
  const originalGapSet = new Set(options.originalGapIds)

  if (options.requireComplete) {
    if (originalGapSet.size !== expectedCount) {
      add('invalid-original-gap-count', `Original gap set must contain ${expectedCount} unique IDs; got ${originalGapSet.size}`)
    }
    if (entries.length !== expectedCount) {
      add('invalid-roadmap-count', `Roadmap must contain ${expectedCount} entries; got ${entries.length}`)
    }
  }

  for (const entry of entries) {
    if (seen.has(entry.id)) add('duplicate-roadmap-entry', `Duplicate roadmap entry ${entry.id}`)
    seen.add(entry.id)
    const matrixEntry = matrixById.get(entry.id)
    if (!matrixEntry) {
      add('unexpected-roadmap-entry', `Roadmap entry ${entry.id} is absent from the matrix`)
    } else if (!['ignored-by-design', 'aligned'].includes(matrixEntry.status)) {
      add('non-gap-roadmap-entry', `Roadmap entry ${entry.id} has non-gap matrix status ${matrixEntry.status}`)
    }
    if (!originalGapSet.has(entry.id)) {
      add('unexpected-roadmap-entry', `Roadmap entry ${entry.id} is absent from the original gap set`)
    }
    if (!WORK_PACKAGES.includes(entry.workPackage) || (entry.fragment !== undefined && entry.fragment !== entry.workPackage)) {
      add('invalid-work-package', `Entry ${entry.id} must remain in its matching ${entry.workPackage} fragment`)
    }
    if (!['present', 'partial', 'missing'].includes(entry.capability)) {
      add('invalid-capability', `Entry ${entry.id} has invalid capability ${entry.capability}`)
    }
    if (entry.capability === 'missing' && entry.consumers.length !== 0) {
      add('invalid-consumers', `Missing entry ${entry.id} must not claim consumers`)
    }
    if (['present', 'partial'].includes(entry.capability) && entry.consumers.length === 0) {
      add('invalid-consumers', `${entry.capability} entry ${entry.id} requires real consumers`)
    }
    if (options.repoRoot) {
      for (const consumer of entry.consumers) {
        if (!isRepositoryFile(options.repoRoot, consumer)) {
          add('invalid-consumer-path', `Entry ${entry.id} references invalid consumer ${consumer}`)
        }
      }
    }
    const scenarios = new Set(entry.acceptanceScenarios)
    if (
      ![...scenarios].some(scene => scene.endsWith('-success')) ||
      ![...scenarios].some(scene => scene.endsWith('-failure')) ||
      [...scenarios].some(scene => scene.trim() === '')
    ) {
      add('invalid-acceptance-scenarios', `Entry ${entry.id} requires distinct success and failure scenarios`)
    }
    if (!['none', 'offline', 'live-required'].includes(entry.externalEvidence)) {
      add('invalid-external-evidence', `Entry ${entry.id} has invalid external evidence`)
    }
    const expectedSpec = ROADMAP_SPEC_OVERRIDES[entry.id] ?? WORK_PACKAGE_SPECS[entry.workPackage]
    if (expectedSpec !== entry.owningSpec) {
      add('invalid-owning-spec', `Entry ${entry.id} must use ${expectedSpec}`)
    }
  }

  if (options.requireComplete) {
    for (const originalId of originalGapSet) {
      if (!seen.has(originalId)) {
        add('missing-roadmap-entry', `Original gap ${originalId} is absent from the roadmap`)
      }
    }
    for (const matrixEntry of matrix.entries) {
      if (matrixEntry.status === 'ignored-by-design' && !originalGapSet.has(matrixEntry.id)) {
        add('missing-roadmap-entry', `Ignored matrix entry ${matrixEntry.id} is absent from the original gap set`)
      }
    }
  }
  return diagnostics
}
