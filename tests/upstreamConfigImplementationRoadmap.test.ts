import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  loadRoadmapFragments,
  validateRoadmap,
  type RoadmapEntry,
} from '../scripts/upstreamConfigImplementationRoadmap.ts'

const baseEntry: RoadmapEntry = {
  id: 'env:EXAMPLE',
  workPackage: 'WP1',
  capability: 'missing',
  consumers: [],
  acceptanceScenarios: ['source-success', 'invalid-value-failure'],
  externalEvidence: 'none',
  owningSpec: 'upstream-settings-runtime',
}

function matrix(statuses = ['ignored-by-design']) {
  return {
    schemaVersion: 1 as const,
    baseline: '2.1.311',
    schemaExclusions: [],
    entries: statuses.map((status, index) => ({ id: `env:E${index}`, status })),
  }
}

describe('roadmap validation', () => {
  test('accepts a complete audited set and preserves later aligned history', () => {
    const entries = [0, 1].map(index => ({
      ...baseEntry,
      id: `env:E${index}`,
    }))
    expect(validateRoadmap(matrix(['ignored-by-design', 'ignored-by-design']), entries, {
      requireComplete: true,
      expectedCount: 2,
    })).toEqual([])
    expect(validateRoadmap(matrix(['aligned', 'ignored-by-design']), entries, {
      requireComplete: true,
      expectedCount: 2,
    })).toEqual([])
  })

  test('rejects duplicates, missing IDs and non-gap statuses', () => {
    const entries = [{ ...baseEntry, id: 'env:E0' }, { ...baseEntry, id: 'env:E0' }]
    const diagnostics = validateRoadmap(matrix(['blocked', 'ignored-by-design', 'ignored-by-design']), entries, {
      requireComplete: true,
      expectedCount: 2,
    })
    expect(diagnostics.map(d => d.code)).toEqual(expect.arrayContaining([
      'duplicate-roadmap-entry',
      'missing-roadmap-entry',
      'non-gap-roadmap-entry',
    ]))
  })

  test('requires consumers and existing paths for present or partial entries', () => {
    const diagnostics = validateRoadmap(matrix(), [{
      ...baseEntry,
      capability: 'present',
      consumers: ['src/does-not-exist.ts'],
    }], { repoRoot: '/definitely-missing-flash-root' })
    expect(diagnostics.map(d => d.code)).toContain('invalid-consumer-path')
  })

  test('requires distinct success and failure scenarios', () => {
    const diagnostics = validateRoadmap(matrix(), [{
      ...baseEntry,
      acceptanceScenarios: ['source-success'],
    }])
    expect(diagnostics.map(d => d.code)).toContain('invalid-acceptance-scenarios')
  })
})

describe('roadmap fragments', () => {
  test('loads sorted fragments and rejects a workPackage/file mismatch', () => {
    const root = mkdtempSync(join(tmpdir(), 'flash-roadmap-'))
    try {
      const auditDir = join(root, 'roadmap-audits')
      mkdirSync(auditDir)
      writeFileSync(join(auditDir, 'WP1.yaml'), `entries:\n  - id: env:EXAMPLE\n    workPackage: WP2\n    capability: missing\n    consumers: []\n    acceptanceScenarios: [source-success, invalid-value-failure]\n    externalEvidence: none\n    owningSpec: upstream-settings-runtime\n`)
      const entries = loadRoadmapFragments(root)
      expect(entries[0]?.fragment).toBe('WP1')
      expect(validateRoadmap(matrix(), entries).map(d => d.code)).toContain('invalid-work-package')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
