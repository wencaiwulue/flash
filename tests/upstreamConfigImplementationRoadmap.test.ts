import { describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, readFileSync, existsSync, unlinkSync } from 'node:fs'
import { parse } from 'yaml'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  loadCompatibilityMatrix,
  loadOriginalGapIds,
  loadRoadmapFragments,
  validateRoadmap,
  writeImplementationRoadmap,
  WP2D_INTEGRATION_HOOK_IDS,
  type RoadmapEntry,
  type ValidateOptions,
} from '../scripts/upstreamConfigImplementationRoadmap.ts'
import { runRoadmapCli } from '../scripts/checkUpstreamConfigImplementationRoadmap.ts'

const baseEntry: RoadmapEntry = {
  id: 'env:EXAMPLE',
  workPackage: 'WP1',
  capability: 'missing',
  consumers: [],
  acceptanceScenarios: ['source-success', 'invalid-value-failure'],
  externalEvidence: 'none',
  owningSpec: 'upstream-settings-runtime',
}

const wp2dConsumers: Record<string, string[]> = {
  'hook:ConfigChange': [
    'src/utils/settings/changeDetector.ts',
    'src/utils/settings/configChangeGate.ts',
    'src/utils/skills/skillChangeDetector.ts',
    'src/utils/hooks.ts',
  ],
  'hook:CwdChanged': [
    'src/utils/hooks/fileChangedWatcher.ts',
    'src/utils/hooks/workspaceEventState.ts',
    'src/utils/hooks.ts',
  ],
  'hook:DirectoryAdded': [
    'src/commands/add-dir/add-dir.tsx',
    'src/utils/sdkQuery.ts',
    'src/cli/print.ts',
    'src/utils/hooks.ts',
  ],
  'hook:FileChanged': [
    'src/utils/hooks/fileChangedWatcher.ts',
    'src/utils/hooks/workspaceEventState.ts',
    'src/utils/hooks.ts',
  ],
  'hook:InstructionsLoaded': [
    'src/utils/claudemd.ts',
    'src/utils/attachments.ts',
    'src/utils/hooks.ts',
  ],
  'hook:SubagentStart': [
    'src/tools/AgentTool/runAgent.ts',
    'src/tools/AgentTool/subagentStartContext.ts',
    'src/utils/hooks.ts',
  ],
  'hook:SubagentStop': [
    'src/tools/AgentTool/runAgent.ts',
    'src/utils/hooks/stopHookPayload.ts',
    'src/utils/hooks.ts',
  ],
  'hook:TaskCreated': [
    'src/tools/TaskCreateTool/TaskCreateTool.ts',
    'src/utils/hooks.ts',
  ],
  'hook:TaskCompleted': [
    'src/tools/TaskUpdateTool/TaskUpdateTool.ts',
    'src/query/stopHooks.ts',
    'src/utils/hooks.ts',
  ],
  'hook:TeammateIdle': ['src/query/stopHooks.ts', 'src/utils/hooks.ts'],
  'hook:Elicitation': [
    'src/services/mcp/elicitationHandler.ts',
    'src/services/mcp/elicitationResponse.ts',
    'src/utils/hooks.ts',
  ],
  'hook:ElicitationResult': [
    'src/services/mcp/elicitationHandler.ts',
    'src/services/mcp/elicitationResponse.ts',
    'src/utils/hooks.ts',
  ],
  'hook:WorktreeCreate': [
    'src/utils/worktree.ts',
    'src/utils/worktreeHookPath.ts',
    'src/utils/hooks.ts',
  ],
  'hook:WorktreeRemove': ['src/utils/worktree.ts', 'src/utils/hooks.ts'],
}

function matrix(statuses = ['ignored-by-design']) {
  return {
    schemaVersion: 1 as const,
    baseline: '2.1.311',
    schemaExclusions: [],
    entries: statuses.map((status, index) => ({ id: `env:E${index}`, status })),
  }
}

function fragmentYaml(id: string, workPackage = 'WP1'): string {
  const owningSpec = workPackage === 'WP2'
    ? 'upstream-query-hooks'
    : 'upstream-settings-runtime'
  return `entries:\n  - id: ${id}\n    workPackage: ${workPackage}\n    capability: missing\n    consumers: []\n    acceptanceScenarios: [source-success, invalid-value-failure]\n    externalEvidence: none\n    owningSpec: ${owningSpec}\n`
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
      originalGapIds: ['env:E0', 'env:E1'],
    })).toEqual([])
    expect(validateRoadmap(matrix(['aligned', 'ignored-by-design']), entries, {
      requireComplete: true,
      expectedCount: 2,
      originalGapIds: ['env:E0', 'env:E1'],
    })).toEqual([])
  })

  test('requires an explicit immutable original gap set', () => {
    expect(() => validateRoadmap(matrix(), [{ ...baseEntry, id: 'env:E0' }], {} as ValidateOptions)).toThrow(
      'originalGapIds is required',
    )
  })

  test('rejects duplicates, missing IDs and non-gap statuses', () => {
    const entries = [{ ...baseEntry, id: 'env:E0' }, { ...baseEntry, id: 'env:E0' }]
    const diagnostics = validateRoadmap(matrix(['blocked', 'ignored-by-design', 'ignored-by-design']), entries, {
      requireComplete: true,
      expectedCount: 2,
      originalGapIds: ['env:E0', 'env:E1'],
    })
    expect(diagnostics.map(d => d.code)).toEqual(expect.arrayContaining([
      'duplicate-roadmap-entry',
      'missing-roadmap-entry',
      'non-gap-roadmap-entry',
    ]))
  })

  test('does not admit a pre-existing aligned ID while dropping original gap history', () => {
    const entries = [{ ...baseEntry, id: 'env:E1' }, { ...baseEntry, id: 'env:E2' }]
    const diagnostics = validateRoadmap(matrix(['aligned', 'ignored-by-design', 'aligned']), entries, {
      requireComplete: true,
      expectedCount: 2,
      originalGapIds: ['env:E0', 'env:E1'],
    })
    expect(diagnostics.map(d => d.code)).toEqual(expect.arrayContaining([
      'missing-roadmap-entry',
      'unexpected-roadmap-entry',
    ]))
  })

  test('requires both success and failure scenarios', () => {
    for (const acceptanceScenarios of [
      ['source-success'],
      ['source-success', 'runtime-consumer-success'],
      ['invalid-value-failure', 'write-failure'],
    ]) {
      const diagnostics = validateRoadmap(matrix(), [{
        ...baseEntry,
        acceptanceScenarios,
      }], { originalGapIds: ['env:E0'] })
      expect(diagnostics.map(d => d.code)).toContain('invalid-acceptance-scenarios')
    }
  })

  test('requires non-empty consumers for present and partial entries', () => {
    for (const capability of ['present', 'partial'] as const) {
      const diagnostics = validateRoadmap(matrix(), [{ ...baseEntry, capability }], { originalGapIds: ['env:E0'] })
      expect(diagnostics.map(d => d.code)).toContain('invalid-consumers')
    }
  })

  test('rejects blank, escaping and directory consumer paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'flash-roadmap-consumers-'))
    try {
      for (const consumer of ['', '.', '../outside.ts']) {
        const diagnostics = validateRoadmap(matrix(), [{
          ...baseEntry,
          capability: 'partial',
          consumers: [consumer],
        }], { repoRoot: root, originalGapIds: ['env:E0'] })
        expect(diagnostics.map(d => d.code)).toContain('invalid-consumer-path')
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('accepts an existing repository file as a consumer', () => {
    const root = mkdtempSync(join(tmpdir(), 'flash-roadmap-consumers-'))
    try {
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src', 'consumer.ts'), 'export const value = 1\n')
      expect(validateRoadmap(matrix(), [{
        ...baseEntry,
        id: 'env:E0',
        capability: 'present',
        consumers: ['src/consumer.ts'],
      }], { repoRoot: root, originalGapIds: ['env:E0'] })).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('rejects a consumer symlink that resolves outside the repository', () => {
    const root = mkdtempSync(join(tmpdir(), 'flash-roadmap-consumers-'))
    const outside = mkdtempSync(join(tmpdir(), 'flash-roadmap-outside-'))
    try {
      mkdirSync(join(root, 'src'))
      writeFileSync(join(outside, 'outside.ts'), 'export const value = 1\n')
      symlinkSync(join(outside, 'outside.ts'), join(root, 'src', 'consumer.ts'))
      const diagnostics = validateRoadmap(matrix(), [{
        ...baseEntry,
        id: 'env:E0',
        capability: 'partial',
        consumers: ['src/consumer.ts'],
      }], { repoRoot: root, originalGapIds: ['env:E0'] })
      expect(diagnostics.map(d => d.code)).toContain('invalid-consumer-path')
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('roadmap fragments', () => {
  test('rejects a workPackage/file mismatch', () => {
    const root = mkdtempSync(join(tmpdir(), 'flash-roadmap-'))
    try {
      const auditDir = join(root, 'roadmap-audits')
      mkdirSync(auditDir)
      writeFileSync(join(auditDir, 'WP1.yaml'), fragmentYaml('env:EXAMPLE', 'WP2'))
      const entries = loadRoadmapFragments(root)
      expect(entries[0]?.fragment).toBe('WP1')
      expect(validateRoadmap(matrix(), entries, { originalGapIds: ['env:EXAMPLE'] }).map(d => d.code)).toContain('invalid-work-package')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('loads fragments in deterministic filename order', () => {
    const root = mkdtempSync(join(tmpdir(), 'flash-roadmap-'))
    try {
      const auditDir = join(root, 'roadmap-audits')
      mkdirSync(auditDir)
      writeFileSync(join(auditDir, 'WP2.yaml'), fragmentYaml('env:SECOND', 'WP2'))
      writeFileSync(join(auditDir, 'WP1.yaml'), fragmentYaml('env:FIRST'))
      expect(loadRoadmapFragments(root).map(entry => entry.id)).toEqual([
        'env:FIRST',
        'env:SECOND',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('rejects null YAML entries with a contextual error', () => {
    const root = mkdtempSync(join(tmpdir(), 'flash-roadmap-'))
    try {
      const auditDir = join(root, 'roadmap-audits')
      mkdirSync(auditDir)
      writeFileSync(join(auditDir, 'WP1.yaml'), 'entries: [null]\n')
      expect(() => loadRoadmapFragments(root)).toThrow('Invalid roadmap entry WP1.yaml entries[0]')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('compatibility matrix loading', () => {
  test('rejects malformed matrix items before validation', () => {
    const root = mkdtempSync(join(tmpdir(), 'flash-roadmap-matrix-'))
    try {
      writeFileSync(join(root, 'compatibility.yaml'), 'schemaVersion: 1\nbaseline: 2.1.311\nentries: [null]\n')
      expect(() => loadCompatibilityMatrix(root)).toThrow('Invalid compatibility matrix entry at index 0')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('implementation roadmap generation', () => {
  test('writes deterministic entries and frozen original IDs without fragment metadata', () => {
    const root = mkdtempSync(join(tmpdir(), 'flash-roadmap-write-'))
    try {
      writeFileSync(join(root, 'compatibility.yaml'), 'schemaVersion: 1\nbaseline: 2.1.311\nentries: []\n')
      writeImplementationRoadmap(root, [{
        ...baseEntry,
        id: 'env:Z_LAST',
        fragment: 'WP1',
      }, {
        ...baseEntry,
        id: 'env:A_FIRST',
        fragment: 'WP1',
      }], ['env:Z_LAST', 'env:A_FIRST'])
      const written = parse(readFileSync(join(root, 'implementation-roadmap.yaml'), 'utf8'))
      expect(written.schemaVersion).toBe(1)
      expect(written.baseline).toBe('2.1.311')
      expect(written.originalGapIds).toEqual(['env:A_FIRST', 'env:Z_LAST'])
      expect(written.entries.map((entry: RoadmapEntry) => entry.id)).toEqual([
        'env:A_FIRST',
        'env:Z_LAST',
      ])
      expect(written.entries[0].fragment).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('loads the real compatibility matrix without rewriting it', () => {
    const fixture = new URL('../fixtures/upstream-config/2.1.311/', import.meta.url).pathname
    const path = join(fixture, 'compatibility.yaml')
    const before = readFileSync(path, 'utf8')
    const matrix = loadCompatibilityMatrix(fixture)
    expect(matrix.baseline).toBe('2.1.311')
    expect(matrix.entries.filter(entry => entry.status === 'ignored-by-design')).toHaveLength(580)
    expect(matrix.entries.filter(entry => entry.status === 'aligned')).toHaveLength(133)
    expect(readFileSync(path, 'utf8')).toBe(before)
  })
})

describe('WP2-D approved integration hook alignment', () => {
  type RawMatrixEntry = {
    id: string
    status: string
    verifiedVersion?: string
    currentReview?: { by: string; at: string; baseline: string }
    spec?: string
    implementation: string[]
    tests: string[]
    evidence: string[]
    notes: string
    dimensions: Record<string, { status: string; evidence: string }>
    exclusion: unknown
  }
  const fixture = new URL('../fixtures/upstream-config/2.1.311/', import.meta.url).pathname
  const matrix = loadCompatibilityMatrix(fixture)
  const matrixById = new Map(matrix.entries.map(entry => [entry.id, entry]))
  const rawMatrix = parse(readFileSync(join(fixture, 'compatibility.yaml'), 'utf8')) as { entries: RawMatrixEntry[] }
  const rawMatrixById = new Map(rawMatrix.entries.map(entry => [entry.id, entry]))
  const wp2Entries = loadRoadmapFragments(fixture).filter(entry => entry.fragment === 'WP2')
  const wp2ById = new Map(wp2Entries.map(entry => [entry.id, entry]))

  test('converts exactly the approved 14 IDs with complete aligned records', () => {
    expect(WP2D_INTEGRATION_HOOK_IDS).toHaveLength(14)
    expect(new Set(WP2D_INTEGRATION_HOOK_IDS).size).toBe(14)
    for (const id of WP2D_INTEGRATION_HOOK_IDS) {
      const entry = rawMatrixById.get(id)!
      expect(entry).toMatchObject({
        id,
        status: 'aligned',
        verifiedVersion: '2.1.311',
        currentReview: { by: 'kimi', at: '2026-12-24', baseline: '2.1.311' },
        spec: 'upstream-integration-hooks',
        exclusion: null,
      })
      expect(entry.implementation.length).toBeGreaterThan(0)
      expect(entry.tests.length).toBeGreaterThan(0)
      expect(entry.evidence.length).toBeGreaterThan(0)
      expect(entry.notes).toContain('独立终审')
      expect(entry.notes).toContain('用户 2026-12-24 批准')
      expect(entry.notes).toContain('未执行')
      expect(Object.keys(entry.dimensions).sort()).toEqual([
        'default', 'path', 'precedence', 'runtime', 'source', 'type',
      ])
      for (const dimension of Object.values(entry.dimensions) as Array<{ status: string; evidence: string }>) {
        expect(dimension.status).toBe('aligned')
        expect(dimension.evidence.length).toBeGreaterThan(0)
      }
    }
    expect(rawMatrix.entries
      .filter((entry: { spec?: string }) => entry.spec === 'upstream-integration-hooks')
      .map((entry: { id: string }) => entry.id)
      .sort()).toEqual([...WP2D_INTEGRATION_HOOK_IDS].sort())
  })

  test('keeps non-target matrix entries and Stop guard ownership unchanged', () => {
    const stop = rawMatrixById.get('hook:Stop')!
    expect(stop).toMatchObject({
      status: 'aligned',
      spec: 'upstream-query-hooks-core',
      currentReview: { at: '2026-12-17' },
    })
    expect(stop.tests).toContain('tests/integration/sdk/wp2-integration-hooks.test.ts')
    expect(stop.evidence).toContain('docs/superpowers/specs/2026-12-21-upstream-integration-hooks-design.md')
    for (const id of ['hook:PreModelSwitch', 'hook:PostModelSwitch']) {
      expect(rawMatrixById.get(id)).toMatchObject({ status: 'aligned', spec: 'upstream-model-switch-hooks' })
    }
    for (const id of ['setting:modelPricing', 'setting:modelPricing.multiplier', 'setting:modelPricing.overrides']) {
      expect(matrixById.get(id)?.status).toBe('ignored-by-design')
    }
  })

  test('records present WP2 consumers without changing scenarios or other WP2 ownership', () => {
    const matcherIds = new Set([
      'hook:ConfigChange', 'hook:DirectoryAdded', 'hook:FileChanged', 'hook:InstructionsLoaded',
      'hook:SubagentStart', 'hook:SubagentStop', 'hook:Elicitation', 'hook:ElicitationResult',
    ])
    for (const id of WP2D_INTEGRATION_HOOK_IDS) {
      const entry = wp2ById.get(id)
      expect(entry).toMatchObject({
        id,
        workPackage: 'WP2',
        capability: 'present',
        consumers: wp2dConsumers[id],
        externalEvidence: 'offline',
        owningSpec: 'upstream-integration-hooks',
      })
      expect(entry?.acceptanceScenarios).toEqual([
        'real-trigger-success',
        matcherIds.has(id) ? 'matcher-success' : 'event-payload-success',
        'stdout-success',
        'invalid-hook-failure',
        'exit-code-failure',
        'timeout-abort-failure',
        'resource-unregister-failure',
      ])
      for (const consumer of entry?.consumers ?? []) {
        expect(existsSync(join(fixture, '../../..', consumer))).toBe(true)
      }
    }
    for (const entry of wp2Entries.filter(entry => !WP2D_INTEGRATION_HOOK_IDS.includes(entry.id as typeof WP2D_INTEGRATION_HOOK_IDS[number]))) {
      expect(entry.owningSpec).toBe('upstream-query-hooks')
    }
    expect(wp2ById.get('hook:Stop')).toMatchObject({ capability: 'present', owningSpec: 'upstream-query-hooks' })
    expect(wp2ById.get('hook:Notification')).toMatchObject({ capability: 'partial', owningSpec: 'upstream-query-hooks' })
  })

  test('preserves exact counts and the frozen 620 original gap IDs', () => {
    expect(matrix.entries.filter(entry => entry.status === 'aligned')).toHaveLength(133)
    expect(matrix.entries.filter(entry => entry.status === 'ignored-by-design')).toHaveLength(580)
    expect(matrix.entries.filter(entry => entry.status === 'blocked')).toHaveLength(8)
    expect(matrix.entries.filter(entry => entry.status === 'excluded')).toHaveLength(10)
    const origin = JSON.parse(readFileSync(join(fixture, 'implementation-roadmap.origin.json'), 'utf8'))
    expect(origin.originalGapIds).toHaveLength(620)
    expect(new Set(origin.originalGapIds).size).toBe(620)
    expect(loadOriginalGapIds(fixture, matrix)).toEqual([...origin.originalGapIds].sort())
    for (const id of WP2D_INTEGRATION_HOOK_IDS) expect(origin.originalGapIds).toContain(id)
    const generated = parse(readFileSync(join(fixture, 'implementation-roadmap.yaml'), 'utf8'))
    expect(generated.originalGapIds).toEqual([...origin.originalGapIds].sort())
    expect(generated.entries).toHaveLength(620)
    expect(new Set(generated.entries.map((entry: RoadmapEntry) => entry.id)).size).toBe(620)
  })
})

describe('roadmap CLI and persistence', () => {
  function cliFixture(): string {
    const root = mkdtempSync(join(tmpdir(), 'flash-roadmap-cli-'))
    writeFileSync(join(root, 'compatibility.yaml'), JSON.stringify({
      schemaVersion: 1,
      baseline: '2.1.311',
      entries: [
        { id: 'env:E0', status: 'ignored-by-design' },
        { id: 'env:E1', status: 'ignored-by-design' },
      ],
    }))
    mkdirSync(join(root, 'roadmap-audits'))
    writeFileSync(join(root, 'roadmap-audits', 'WP1.yaml'), `entries:\n  - id: env:E0\n    workPackage: WP1\n    capability: missing\n    consumers: []\n    acceptanceScenarios: [source-success, invalid-value-failure]\n    externalEvidence: none\n    owningSpec: upstream-settings-runtime\n  - id: env:E1\n    workPackage: WP1\n    capability: missing\n    consumers: []\n    acceptanceScenarios: [source-success, invalid-value-failure]\n    externalEvidence: none\n    owningSpec: upstream-settings-runtime\n`)
    return root
  }

  test('freezes original IDs after matrix entries become aligned', () => {
    const root = cliFixture()
    try {
      const initial = loadCompatibilityMatrix(root)
      expect(loadOriginalGapIds(root, initial)).toEqual(['env:E0', 'env:E1'])
      writeImplementationRoadmap(root, loadRoadmapFragments(root), ['env:E0', 'env:E1'])
      writeFileSync(join(root, 'compatibility.yaml'), JSON.stringify({
        schemaVersion: 1,
        baseline: '2.1.311',
        entries: [
          { id: 'env:E0', status: 'aligned' },
          { id: 'env:E1', status: 'ignored-by-design' },
        ],
      }))
      expect(loadOriginalGapIds(root, loadCompatibilityMatrix(root))).toEqual(['env:E0', 'env:E1'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('produces byte-identical output on repeated writes', () => {
    const root = cliFixture()
    try {
      const entries = loadRoadmapFragments(root)
      writeImplementationRoadmap(root, entries, ['env:E0', 'env:E1'])
      const first = readFileSync(join(root, 'implementation-roadmap.yaml'), 'utf8')
      writeImplementationRoadmap(root, entries, ['env:E1', 'env:E0'])
      expect(readFileSync(join(root, 'implementation-roadmap.yaml'), 'utf8')).toBe(first)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('validates the persisted artifact in full mode and detects deletion or staleness', () => {
    const root = cliFixture()
    const errors: string[] = []
    spyOn(console, 'log').mockImplementation(() => {})
    spyOn(console, 'error').mockImplementation((value) => { errors.push(String(value)) })
    try {
      expect(runRoadmapCli(['--write'], root, 2)).toBe(0)
      expect(runRoadmapCli([], root, 2)).toBe(0)
      unlinkSync(join(root, 'implementation-roadmap.yaml'))
      expect(runRoadmapCli([], root, 2)).toBe(1)
      expect(runRoadmapCli(['--write'], root, 2)).toBe(0)
      const artifact = parse(readFileSync(join(root, 'implementation-roadmap.yaml'), 'utf8'))
      artifact.entries[0].id = 'env:STALE'
      writeFileSync(join(root, 'implementation-roadmap.yaml'), JSON.stringify(artifact))
      expect(runRoadmapCli([], root, 2)).toBe(1)
      expect(runRoadmapCli(['--write'], root, 2)).toBe(0)
      artifact.originalGapIds = ['env:WRONG']
      writeFileSync(join(root, 'implementation-roadmap.yaml'), JSON.stringify(artifact))
      expect(runRoadmapCli([], root, 2)).toBe(1)
      expect(errors.join('\n')).toContain('stale-original-gap-ids')
    } finally {
      mock.restore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('supports unassigned and fragment modes and rejects empty or bare fragments', () => {
    const root = cliFixture()
    const logs: string[] = []
    spyOn(console, 'log').mockImplementation((value) => { logs.push(String(value)) })
    spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(runRoadmapCli(['--unassigned'], root, 2)).toBe(0)
      expect(logs).toEqual([])
      expect(runRoadmapCli(['--fragment', 'WP1'], root, 2)).toBe(0)
      expect(runRoadmapCli(['--fragment', 'WP2'], root, 2)).toBe(1)
      expect(() => runRoadmapCli(['--write', '--fragment'], root, 2)).toThrow('--fragment requires')
      expect(existsSync(join(root, 'implementation-roadmap.yaml'))).toBe(false)
      expect(existsSync(join(root, 'implementation-roadmap.origin.json'))).toBe(false)
    } finally {
      mock.restore()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
