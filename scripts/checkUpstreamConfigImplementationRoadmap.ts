import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  loadCompatibilityMatrix,
  loadOriginalGapIds,
  loadRoadmapFragments,
  validatePersistedRoadmap,
  validateRoadmap,
  writeImplementationRoadmap,
  WORK_PACKAGES,
  type WorkPackage,
} from './upstreamConfigImplementationRoadmap.ts'

export function runRoadmapCli(
  args: readonly string[],
  fixtureDir = resolve(process.cwd(), 'fixtures/upstream-config/2.1.311'),
  expectedCount = 620,
): number {
  const fragmentIndex = args.indexOf('--fragment')
  const fragment = fragmentIndex >= 0 ? args[fragmentIndex + 1] : undefined
  if (fragmentIndex >= 0 && (!fragment || !WORK_PACKAGES.includes(fragment as WorkPackage))) {
    throw new Error('--fragment requires a WP1-WP8 value')
  }

  const matrix = loadCompatibilityMatrix(fixtureDir)
  const entries = loadRoadmapFragments(fixtureDir)
  const originalGapIds = loadOriginalGapIds(fixtureDir, matrix)

  if (args.includes('--unassigned')) {
    const assigned = new Set(entries.map(entry => entry.id))
    for (const entry of matrix.entries) {
      if (entry.status === 'ignored-by-design' && !assigned.has(entry.id)) console.log(entry.id)
    }
    return 0
  }

  if (args.includes('--write')) writeImplementationRoadmap(fixtureDir, entries, originalGapIds)

  const selected = fragment
    ? entries.filter(entry => entry.fragment === fragment)
    : entries
  const diagnostics = validateRoadmap(matrix, selected, {
    requireComplete: !fragment,
    expectedCount,
    repoRoot: process.cwd(),
    originalGapIds,
  })
  if (fragment && selected.length === 0) {
    diagnostics.push({ code: 'empty-roadmap-fragment', message: `${fragment} has no audited entries` })
  }
  if (!fragment) {
    if (!existsSync(resolve(fixtureDir, 'implementation-roadmap.origin.json'))) {
      diagnostics.push({ code: 'missing-original-gap-origin', message: 'implementation-roadmap.origin.json is missing' })
    }
    diagnostics.push(...validatePersistedRoadmap(fixtureDir, entries, originalGapIds))
  }
  for (const diagnostic of diagnostics) {
    console.error(`${diagnostic.code}: ${diagnostic.message}`)
  }
  console.log(`roadmap entries: ${selected.length}; diagnostics: ${diagnostics.length}`)
  return diagnostics.length === 0 ? 0 : 1
}

if (import.meta.main) {
  process.exitCode = runRoadmapCli(process.argv.slice(2))
}
