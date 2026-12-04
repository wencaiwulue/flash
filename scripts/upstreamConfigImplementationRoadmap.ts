import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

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
}

export function loadCompatibilityMatrix(fixtureDir: string): CompatibilityMatrix {
  const value = parse(readFileSync(join(fixtureDir, 'compatibility.yaml'), 'utf8'))
  if (!value || value.schemaVersion !== 1 || typeof value.baseline !== 'string' || !Array.isArray(value.entries)) {
    throw new Error('Invalid compatibility matrix envelope')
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
    return value.entries.map((entry: Partial<RoadmapEntry>, index: number) => {
      if (
        typeof entry.id !== 'string' || entry.id === '' ||
        typeof entry.workPackage !== 'string' ||
        typeof entry.capability !== 'string' ||
        !Array.isArray(entry.consumers) || !entry.consumers.every(value => typeof value === 'string') ||
        !Array.isArray(entry.acceptanceScenarios) || !entry.acceptanceScenarios.every(value => typeof value === 'string') ||
        typeof entry.externalEvidence !== 'string' ||
        typeof entry.owningSpec !== 'string'
      ) {
        throw new Error(`Invalid roadmap entry ${file} entries[${index}]`)
      }
      return { ...(entry as RoadmapEntry), fragment }
    })
  })
}

export function validateRoadmap(
  matrix: CompatibilityMatrix,
  entries: RoadmapEntryInput[],
  options: ValidateOptions = {},
): RoadmapDiagnostic[] {
  const diagnostics: RoadmapDiagnostic[] = []
  const add = (code: string, message: string) => diagnostics.push({ code, message })
  const matrixById = new Map(matrix.entries.map(entry => [entry.id, entry]))
  const seen = new Set<string>()
  const expectedCount = options.expectedCount ?? 620

  if (options.requireComplete && entries.length !== expectedCount) {
    add('invalid-roadmap-count', `Roadmap must contain ${expectedCount} entries; got ${entries.length}`)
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
        if (!existsSync(join(options.repoRoot, consumer))) {
          add('invalid-consumer-path', `Entry ${entry.id} references missing consumer ${consumer}`)
        }
      }
    }
    const scenarios = new Set(entry.acceptanceScenarios)
    if (scenarios.size < 2 || [...scenarios].some(scene => scene.trim() === '')) {
      add('invalid-acceptance-scenarios', `Entry ${entry.id} requires distinct success and failure scenarios`)
    }
    if (!['none', 'offline', 'live-required'].includes(entry.externalEvidence)) {
      add('invalid-external-evidence', `Entry ${entry.id} has invalid external evidence`)
    }
    if (WORK_PACKAGE_SPECS[entry.workPackage] !== entry.owningSpec) {
      add('invalid-owning-spec', `Entry ${entry.id} must use ${WORK_PACKAGE_SPECS[entry.workPackage]}`)
    }
  }

  if (options.requireComplete) {
    for (const matrixEntry of matrix.entries) {
      if (matrixEntry.status === 'ignored-by-design' && !seen.has(matrixEntry.id)) {
        add('missing-roadmap-entry', `Ignored matrix entry ${matrixEntry.id} is absent from the roadmap`)
      }
    }
  }
  return diagnostics
}
