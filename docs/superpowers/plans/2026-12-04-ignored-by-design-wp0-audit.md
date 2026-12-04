# WP0 功能缺口审计与归属 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 2.1.311 的 620 个 ignored-by-design 条目建立唯一工作包归属、真实能力审计、验收场景和机器可校验的路线图，不提前实现功能或修改矩阵状态。

**Architecture:** WP1–WP8 分别维护小型审计片段；类型化加载器合并并校验片段，再生成版本化 `implementation-roadmap.yaml`。完整校验要求路线图固定包含 620 个原始缺口，当前 ignored 条目必须全部被覆盖；后续真实实现转 aligned 时仍保留其路线图历史。

**Tech Stack:** Bun、TypeScript、YAML、Bun test、现有 upstream compatibility matrix。

## Global Constraints

- 主责设计：`docs/superpowers/specs/2026-12-04-ignored-by-design-implementation-roadmap-design.md`。
- 执行基线为 PR #17 head `5a81ad1` 加路线图 spec 提交 `842b2c4`；执行时用 superpowers:using-git-worktrees 创建独立工作区。2026-12-04 用户修订交付分支：WP0 终审后复用 `worktree-upstream-config-b0`，但 PR #17 不因此合并到 main。
- 本任务只审计、分配和校验 620 条；不得批量修改 compatibility matrix 状态。
- 只有真实运行时消费者才能支持 `present` 或 `partial`；字符串/schema/env 注入不算消费者。
- 每个条目至少有一个成功场景和一个失败场景；外部功能使用 `live-required`，未实测不得写成通过。
- 不访问真实账号、不提交凭据、HOME、OAuth token、上游二进制或完整私有文档。
- 提交只包含本任务文件，信息以 `Co-Authored-By: Kimi <noreply@anthropic.com>` 结尾。
- 测试以命令退出码和失败文件列表为准；每个任务完成后进行独立 spec/code review。

---

### Task 1: 路线图类型、片段加载与核心校验

**Files:**
- Create: `scripts/upstreamConfigImplementationRoadmap.ts`
- Create: `tests/upstreamConfigImplementationRoadmap.test.ts`

**Interfaces:**
- Consumes: `fixtures/upstream-config/2.1.311/compatibility.yaml` 的 `schemaVersion/baseline/entries[].id/status`。
- Produces: `WorkPackage`、`RoadmapEntry`、`AuditedRoadmapEntry`、`RoadmapDiagnostic`、`loadCompatibilityMatrix()`、`loadRoadmapFragments()`、`validateRoadmap()`，供 CLI 和全部审计任务使用。

- [ ] **Step 1: 写失败测试**

创建 `tests/upstreamConfigImplementationRoadmap.test.ts`：

```ts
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
```

- [ ] **Step 2: 运行测试并观察 RED**

Run: `bun test tests/upstreamConfigImplementationRoadmap.test.ts`
Expected: FAIL，错误为找不到 `../scripts/upstreamConfigImplementationRoadmap.ts`。

- [ ] **Step 3: 实现最小类型化加载器与校验器**

创建 `scripts/upstreamConfigImplementationRoadmap.ts`：

```ts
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
```

- [ ] **Step 4: 运行测试并观察 GREEN**

Run: `bun test tests/upstreamConfigImplementationRoadmap.test.ts`
Expected: 5 pass、0 fail。

- [ ] **Step 5: 类型检查与提交**

Run: `bun run typecheck`
Expected: exit 0。

```bash
git add scripts/upstreamConfigImplementationRoadmap.ts tests/upstreamConfigImplementationRoadmap.test.ts
git commit -m "Add functional gap roadmap validator" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 2: 路线图生成器与审计 CLI

**Files:**
- Modify: `scripts/upstreamConfigImplementationRoadmap.ts`
- Create: `scripts/checkUpstreamConfigImplementationRoadmap.ts`
- Modify: `tests/upstreamConfigImplementationRoadmap.test.ts`

**Interfaces:**
- Consumes: Task 1 的加载器、类型和 `validateRoadmap()`。
- Produces: `writeImplementationRoadmap()`；CLI `--write`、`--unassigned`、`--fragment WP1`–`WP8`；默认执行完整 620 条校验。

- [ ] **Step 1: 写生成与未分配查询失败测试**

在测试文件追加：

```ts
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import {
  loadCompatibilityMatrix,
  writeImplementationRoadmap,
} from '../scripts/upstreamConfigImplementationRoadmap.ts'

test('writes a deterministic roadmap with fragment metadata removed', () => {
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
  const matrix = loadCompatibilityMatrix(fixture)
  expect(matrix.baseline).toBe('2.1.311')
  expect(matrix.entries.filter(entry => entry.status === 'ignored-by-design')).toHaveLength(620)
})
```

- [ ] **Step 2: 运行测试并观察 RED**

Run: `bun test tests/upstreamConfigImplementationRoadmap.test.ts`
Expected: 新测试因 `writeImplementationRoadmap` 尚未导出而 FAIL。

- [ ] **Step 3: 实现确定性生成器**

在 `scripts/upstreamConfigImplementationRoadmap.ts` 增加：

```ts
import { writeFileSync } from 'node:fs'
import { stringify } from 'yaml'

export function loadOriginalGapIds(
  fixtureDir: string,
  matrix: CompatibilityMatrix,
): string[] {
  const path = join(fixtureDir, 'implementation-roadmap.yaml')
  if (existsSync(path)) {
    const existing = parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(existing?.originalGapIds) || !existing.originalGapIds.every((id: unknown) => typeof id === 'string')) {
      throw new Error('implementation-roadmap.yaml has an invalid originalGapIds array')
    }
    return [...existing.originalGapIds].sort()
  }
  return matrix.entries
    .filter(entry => entry.status === 'ignored-by-design')
    .map(entry => entry.id)
    .sort()
}

export function writeImplementationRoadmap(
  fixtureDir: string,
  entries: RoadmapEntryInput[],
  originalGapIds: string[],
): void {
  const output = {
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
  writeFileSync(
    join(fixtureDir, 'implementation-roadmap.yaml'),
    stringify(output, { lineWidth: 0 }),
  )
}
```

- [ ] **Step 4: 实现 CLI**

创建 `scripts/checkUpstreamConfigImplementationRoadmap.ts`：

```ts
import { resolve } from 'node:path'
import {
  loadCompatibilityMatrix,
  loadOriginalGapIds,
  loadRoadmapFragments,
  validateRoadmap,
  writeImplementationRoadmap,
  WORK_PACKAGES,
  type WorkPackage,
} from './upstreamConfigImplementationRoadmap.ts'

export function runRoadmapCli(
  args: readonly string[],
  fixtureDir = resolve(process.cwd(), 'fixtures/upstream-config/2.1.311'),
): number {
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

  const fragmentIndex = args.indexOf('--fragment')
  const fragment = fragmentIndex >= 0 ? args[fragmentIndex + 1] : undefined
  if (fragment && !WORK_PACKAGES.includes(fragment as WorkPackage)) {
    throw new Error(`Invalid fragment ${fragment}`)
  }
  const selected = fragment
    ? entries.filter(entry => entry.fragment === fragment)
    : entries
  const diagnostics = validateRoadmap(matrix, selected, {
    requireComplete: !fragment,
    repoRoot: process.cwd(),
    originalGapIds,
  })
  if (fragment && selected.length === 0) {
    diagnostics.push({ code: 'empty-roadmap-fragment', message: `${fragment} has no audited entries` })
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
```

- [ ] **Step 5: 运行 GREEN 与 CLI 失败语义**

Run: `bun test tests/upstreamConfigImplementationRoadmap.test.ts`
Expected: 7 pass、0 fail。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts`
Expected: exit 1；尚无审计片段，出现 `invalid-roadmap-count` 和 620 条 `missing-roadmap-entry`。不得修改 compatibility matrix 来消除这些诊断。

- [ ] **Step 6: 类型检查与提交**

Run: `bun run typecheck`
Expected: exit 0。

```bash
git add scripts/upstreamConfigImplementationRoadmap.ts scripts/checkUpstreamConfigImplementationRoadmap.ts tests/upstreamConfigImplementationRoadmap.test.ts
git commit -m "Add functional gap roadmap audit CLI" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 3: WP1 Settings/来源运行时审计

**Files:**
- Create: `fixtures/upstream-config/2.1.311/roadmap-audits/WP1.yaml`
- Create: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`

**Interfaces:**
- Consumes: CLI `--unassigned` 和 Task 1 的条目结构。
- Produces: 所有 Settings、来源、配置继承与写回条目的 WP1 记录；`owningSpec` 固定为 `upstream-settings-runtime`。

- [ ] **Step 1: 列出未分配条目并划清边界**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --unassigned`
Expected: 输出当前 620 个 ID。

将 hooks/query 分给 WP2，模型/provider/auth 分给 WP3，安全执行分给 WP4，Code Mode/workflow 分给 WP5，MCP/plugin/skill 分给 WP6，Remote/SSH/channels 分给 WP7，终端/UI/平台运维分给 WP8。WP1 只接收配置基础设施、`parentSettingsBehavior`、`managedSourcesBehavior` 及纯来源/继承条目，不因为某配置使用 settings 就把它从实际功能 WP 抢走。

- [ ] **Step 2: 对每个候选条目执行真实消费者审计**

对 setting 使用其精确路径，对 env 使用完整变量名：

```bash
rg -n -F 'parentSettingsBehavior' src tests
rg -n -F 'managedSourcesBehavior' src tests
```

逐个读取匹配代码。`present` 要求已有真实消费者和已有行为测试；`partial` 要求已有真实消费者但上游行为未完整；没有可验证消费者时用 `missing` 且 `consumers: []`。不得仅凭同名字符串判为 present。

- [ ] **Step 3: 写 WP1 审计片段**

`WP1.yaml` 顶层使用 `entries:`，每条包含 Task 1 定义的完整字段。`workPackage: WP1`、`owningSpec: upstream-settings-runtime`。

每条至少选择两个场景，且必须包含一个成功和一个失败场景：`source-precedence-success`、`disabled-source-isolation-success`、`runtime-consumer-success`、`invalid-value-failure`、`managed-corrupt-failure`、`write-failure-rollback`。只记录与该条目上游语义有关的场景；不得只写一个泛化 runtime 场景。

纯本地条目使用 `externalEvidence: none`；需要离线协议 double 的用 `offline`；真实账号或系统服务用 `live-required`。

- [ ] **Step 4: 校验 WP1 并生成部分路线图**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --fragment WP1`
Expected: `diagnostics: 0`。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --write`
Expected: exit 1 并仅报告其他尚未审计 WP 的缺失；生成 `implementation-roadmap.yaml`。不得把缺失诊断当作 WP1 通过证据。

- [ ] **Step 5: 提交 WP1 审计**

```bash
git add fixtures/upstream-config/2.1.311/roadmap-audits/WP1.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml
git commit -m "Audit settings runtime functional gaps" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 4: WP2 Query/Hooks 审计

**Files:**
- Create: `fixtures/upstream-config/2.1.311/roadmap-audits/WP2.yaml`
- Modify: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`

**Interfaces:**
- Produces: 全部 hook、Query、cache/token、事件与 SDK 触发条目；`owningSpec: upstream-query-hooks`。

- [ ] **Step 1: 确定 WP2 范围**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --unassigned`
Expected: 不输出 WP1 已审计 ID。

全部 `hook:` 条目归 WP2。Query 生命周期、cache/token、PostModelSwitch、headless/SDK 事件行为也归 WP2。不得把 hook 仅因写在 settings.json 中而归 WP1。

- [ ] **Step 2: 审计真实触发与现有测试**

```bash
rg -n -F 'PostModelSwitch' src tests
rg -n -F 'additionalContext' src/QueryEngine.ts src/utils tests
rg -n 'cache|token' src/QueryEngine.ts src/utils/sdkQuery.ts tests
```

逐个 hook 检查注册、真实触发、matcher、stdout/exit、timeout/abort 和注销。`present` 必须有真实触发与行为测试；只有 schema/枚举时使用 `missing`，有触发但协议不完整时使用 `partial`。

- [ ] **Step 2: 写 WP2 片段**

每条至少包含一个成功和一个失败场景：`real-trigger-success`、`matcher-success`、`stdout-success`、`query-next-request-success`、`invalid-hook-failure`、`exit-code-failure`、`timeout-abort-failure`、`resource-unregister-failure`。按条目协议选择，禁止用单一场景覆盖全部 33 个 hook。

`externalEvidence` 通常为 `offline`；纯本地 matcher 可为 `none`；真实外部 hook 服务为 `live-required`。

- [ ] **Step 3: 校验、生成与提交**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --fragment WP2`
Expected: `diagnostics: 0`。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --write`
Expected: 仍报告后续 WP 缺失，WP2 自身无诊断。

```bash
git add fixtures/upstream-config/2.1.311/roadmap-audits/WP2.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml
git commit -m "Audit query and hook functional gaps" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 5: WP3 Model/Provider/Auth 审计

**Files:**
- Create: `fixtures/upstream-config/2.1.311/roadmap-audits/WP3.yaml`
- Modify: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`

**Interfaces:**
- Produces: 模型、provider、认证、凭据刷新、模型访问与 fallback 条目；`owningSpec: upstream-model-provider-auth`。

- [ ] **Step 1: 审计模型和认证消费者**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --unassigned`

```bash
rg -n -F 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE' src tests
rg -n 'availableModels|deniedModels|fallbackModel|modelAccess' src tests
rg -n 'awsAuthRefresh|gcpAuthRefresh|forceLoginMethod|gateway' src tests
rg -n 'Bedrock|Vertex|Foundry' src/utils/model src/utils/auth.ts tests
```

只有实际改变模型请求或认证行为的代码才算消费者。模型名称出现在静态列表而没有消费者时仍归 missing/partial，不得判 present。

- [ ] **Step 2: 写 WP3 片段**

每条至少包含一个成功和一个失败场景：`alias-resolution-success`、`provider-request-success`、`allow-deny-success`、`fallback-success`、`credential-missing-failure`、`model-unavailable-failure`、`provider-mismatch-failure`、`fallback-disabled-failure`。

真实 provider、OAuth、AWS/GCP、gateway 使用 `live-required`；纯模型解析使用 `none`；mock provider 协议使用 `offline`，但仍需评估真实服务门槛。

- [ ] **Step 3: 校验、生成与提交**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --fragment WP3`
Expected: `diagnostics: 0`。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --write`

```bash
git add fixtures/upstream-config/2.1.311/roadmap-audits/WP3.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml
git commit -m "Audit model provider and auth gaps" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 6: WP4 安全与执行边界审计

**Files:**
- Create: `fixtures/upstream-config/2.1.311/roadmap-audits/WP4.yaml`
- Modify: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`

**Interfaces:**
- Produces: permissions、sandbox、worktree、process、safe/auto-mode 执行边界条目；`owningSpec: upstream-security-execution`。

- [ ] **Step 1: 审计实际执行前裁决**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --unassigned`

```bash
rg -n 'blockReads|blockWrites|permissions|denyInstead' src/utils/permissions src/components tests
rg -n 'sandbox|denyWrite|allowRead|enableWeaker' src/utils/sandbox src/entrypoints tests
rg -n 'worktree|processWrapper|safeMode|disableAutoMode' src tests
```

必须追踪到实际执行前调用；只有配置 UI 或错误消息不算完整消费者。危险行为审计只读代码和隔离测试，不执行真实破坏性命令。

- [ ] **Step 2: 写 WP4 片段**

每条至少包含一个成功和一个失败场景：`allowed-execution-success`、`managed-policy-success`、`cleanup-success`、`deny-no-execution-failure`、`path-escape-failure`、`invalid-managed-fail-closed`、`process-abort-failure`、`cleanup-failure`。

本地执行通常为 `none` 或 `offline`；需要真实企业策略/平台沙箱的条目使用 `live-required`。

- [ ] **Step 3: 校验、生成与提交**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --fragment WP4`
Expected: `diagnostics: 0`。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --write`

```bash
git add fixtures/upstream-config/2.1.311/roadmap-audits/WP4.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml
git commit -m "Audit security and execution gaps" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 7: WP5 Code Mode 与工作流审计

**Files:**
- Create: `fixtures/upstream-config/2.1.311/roadmap-audits/WP5.yaml`
- Modify: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`

**Interfaces:**
- Produces: Code Mode、code execution、workflow、后台任务、usage-limit 恢复条目；`owningSpec: upstream-code-mode-workflows`。

- [ ] **Step 1: 固定 Code Mode 证据并审计消费者**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --unassigned`

```bash
rg -n -F 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE' src tests fixtures/upstream-config/2.1.311
rg -n 'workflow|autoContinueAtUsageLimit|ASYNC_AGENT_STALL|code execution' src tests
```

2.1.311 inventory 已证明上游入口存在，但 flash 没有消费者时记录 `missing` 和 `consumers: []`。不得把上游 inventory 路径写成 flash consumer。WP5 子 spec 必须另行确定 Code Mode 的工具/UI/执行协议，本任务不猜这些行为。

- [ ] **Step 2: 写 WP5 片段**

每条至少包含一个成功和一个失败场景：`activation-success`、`execution-success`、`resume-success`、`workflow-success`、`managed-disabled-failure`、`unsupported-account-failure`、`cancel-timeout-failure`、`usage-limit-failure`。

Code Mode、真实执行服务和账号资格使用 `live-required`；纯本地 workflow 状态机可使用 `offline`，但需要账号的激活路径仍须标 live-required。

- [ ] **Step 3: 校验、生成与提交**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --fragment WP5`
Expected: `diagnostics: 0`。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --write`

```bash
git add fixtures/upstream-config/2.1.311/roadmap-audits/WP5.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml
git commit -m "Audit code mode and workflow gaps" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 8: WP6 MCP/Plugin/Skill 审计

**Files:**
- Create: `fixtures/upstream-config/2.1.311/roadmap-audits/WP6.yaml`
- Modify: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`

**Interfaces:**
- Produces: MCP、插件、市场、技能、同步与信任条目；`owningSpec: upstream-mcp-plugin-skill`。

- [ ] **Step 1: 审计安装到清理的完整生命周期**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --unassigned`

```bash
rg -n 'pluginConfigs|syncClaudeAiPlugins|syncClaudeAiSkills|enabledPlugins' src tests
rg -n 'marketplace|pluginTrust|strictKnownMarketplaces' src/utils/plugins tests
rg -n 'McpServer|mcpServers|skill.*shell|Skill' src/services src/utils src/tools tests
```

分别检查安装、信任、配置、加载、执行、更新、卸载和 secret 清理。只有读取配置而没有加载/执行行为时使用 partial；只有类型定义时使用 missing。

- [ ] **Step 2: 写 WP6 片段**

每条至少包含一个成功和一个失败场景：`install-load-success`、`trust-success`、`configure-success`、`sync-success`、`uninstall-cleanup-success`、`trust-reject-failure`、`invalid-package-failure`、`save-failure-rollback`、`sync-interrupt-failure`、`secret-cleanup-failure`。

本地文件插件可用 `none`；mock MCP/市场为 `offline`；真实市场、账号同步和真实 MCP 服务为 `live-required`。

- [ ] **Step 3: 校验、生成与提交**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --fragment WP6`
Expected: `diagnostics: 0`。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --write`

```bash
git add fixtures/upstream-config/2.1.311/roadmap-audits/WP6.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml
git commit -m "Audit MCP plugin and skill gaps" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 9: WP7 Remote 与外部集成审计

**Files:**
- Create: `fixtures/upstream-config/2.1.311/roadmap-audits/WP7.yaml`
- Modify: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`

**Interfaces:**
- Produces: Remote Control、remote managed、teleport、SSH、Cloud/Desktop、channels/cross-session 条目；`owningSpec: upstream-remote-integrations`。

- [ ] **Step 1: 审计真实远程会话路径**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --unassigned`

```bash
rg -n 'remoteControl|defaultEnvironmentId|ccpool_|teleportToRemote' src tests
rg -n 'remoteManaged|crossSession|peerSessions|channelsEnabled' src tests
rg -n 'sshHost|sshConfigs|Cloud|Desktop' src tests
```

协议 fake 与真实服务证据分开记录。只有 mock POST 的路径最多支持 partial，不得据此宣称真实 Cloud/Desktop 已验证。

- [ ] **Step 2: 写 WP7 片段**

每条至少包含一个成功和一个失败场景：`session-create-success`、`reconnect-dedupe-success`、`trusted-source-success`、`archive-cleanup-success`、`auth-failure`、`environment-unavailable-failure`、`stream-interrupt-failure`、`untrusted-source-failure`、`cleanup-failure`。

远程服务、Cloud/Desktop、真实 SSH、企业策略统一标 `live-required`；纯本地环境解析可用 `none`，但对应远程会话场景仍需保留 live 验收。

- [ ] **Step 3: 校验、生成与提交**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --fragment WP7`
Expected: `diagnostics: 0`。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --write`

```bash
git add fixtures/upstream-config/2.1.311/roadmap-audits/WP7.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml
git commit -m "Audit remote and external integration gaps" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 10: WP8 终端/UI/平台与运维审计

**Files:**
- Create: `fixtures/upstream-config/2.1.311/roadmap-audits/WP8.yaml`
- Modify: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`

**Interfaces:**
- Produces: 所有剩余的 TUI、通知、终端、无障碍、遥测、更新、voice、平台与运维条目；`owningSpec: upstream-terminal-platform-operations`。

- [ ] **Step 1: 收拢全部剩余条目**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --unassigned`
Expected: 只剩 WP8 条目；若出现 hook/model/security/Code Mode/MCP/Remote 条目，返回对应 WP 修正，而不是为了清零强行归 WP8。

```bash
rg -n 'spinnerTips|timeFormat|viewMode|maxProseWidth|prefersReducedMotion' src tests
rg -n 'notification|notif|terminal|accessibility|voice' src/components src/services src/utils tests
rg -n 'telemetry|autoUpdate|minimumVersion|wslInheritsWindowsSettings' src tests
```

UI 必须追到 Ink 渲染/输入，通知必须追到实际投递，平台配置必须追到系统调用或能力检测。只显示设置但无实际行为时用 partial。

- [ ] **Step 2: 写 WP8 片段**

每条至少包含一个成功和一个失败场景：`render-consumer-success`、`input-change-success`、`capability-detect-success`、`terminal-restore-success`、`platform-unsupported-failure`、`notification-delivery-failure`、`external-side-effect-failure`、`shutdown-cleanup-failure`。

纯 Ink/本地配置使用 `none`；PTY/OSC/BEL/mock 平台为 `offline`；真实 OS 通知、voice、Desktop、更新服务为 `live-required`。

- [ ] **Step 3: 校验、生成与提交**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --fragment WP8`
Expected: `diagnostics: 0`。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --write`
Expected: 完整 620 条已生成，不再出现 missing-roadmap-entry。

```bash
git add fixtures/upstream-config/2.1.311/roadmap-audits/WP8.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml
git commit -m "Audit terminal platform and operations gaps" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 11: WP0 完整性与发布门禁

**Files:**
- Modify only if review evidence requires: `fixtures/upstream-config/2.1.311/roadmap-audits/WP1.yaml`–`WP8.yaml`
- Verify without rewriting: `fixtures/upstream-config/2.1.311/compatibility.yaml`
- Verify: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`

**Interfaces:**
- Consumes: WP1–WP8 全部审计片段。
- Produces: 620 条唯一归属、0 重复、0 遗漏、0 非法消费者、0 空验收场景的 WP0 终态证据。

- [ ] **Step 1: 检查路线图完整性与未分配列表**

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --unassigned`
Expected: 无输出、exit 0。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts`
Expected: `roadmap entries: 620; diagnostics: 0`，exit 0。

Run: `git diff --exit-code 5a81ad1 -- fixtures/upstream-config/2.1.311/compatibility.yaml`
Expected: exit 0，证明 WP0 未修改兼容矩阵。

- [ ] **Step 2: 运行完整质量门**

Run: `bun run typecheck`
Expected: exit 0。

Run: `bun run test`
Expected: exit 0，且无 `Failed test files`。

Run: `bun run build`
Expected: exit 0。

Run: `bun scripts/check-design-docs.ts`
Expected: exit 0，`0 errors`；既有 draft warnings 不作为通过数量宣传。

- [ ] **Step 3: 独立终审并处理发现**

独立 reviewer 必须检查：

1. 620 条与 PR #17 原始 ignored 集合一致；
2. WP 归属没有按数量机械分配；
3. present/partial 的消费者真实存在且能力级别没有夸大；
4. 每条有成功与失败场景，live-required 边界正确；
5. compatibility matrix 未改状态。

Critical/Important 必须修复并复审；Minor 记录台账并由终审决定是否阻塞。

- [ ] **Step 4: 提交最终校验修正（仅在 Steps 1–3 有文件变化时）**

```bash
git add scripts/upstreamConfigImplementationRoadmap.ts scripts/checkUpstreamConfigImplementationRoadmap.ts tests/upstreamConfigImplementationRoadmap.test.ts fixtures/upstream-config/2.1.311/roadmap-audits fixtures/upstream-config/2.1.311/implementation-roadmap.yaml
git commit -m "Complete functional gap roadmap audit" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

若门禁和评审无文件变化，不创建空提交。WP0 完成后，下一个规划对象仍是 WP1 的独立功能 spec/plan，不直接开始批量实现。
