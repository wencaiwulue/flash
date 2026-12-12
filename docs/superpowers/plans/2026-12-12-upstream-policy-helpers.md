# WP1-C Policy Helpers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 真实实现 `policyHelper` 与 `policyHelpers` 的配置、执行、策略快照、刷新和远程切换，并将四个矩阵条目在最终批准后转为 aligned。

**Architecture:** 新增配置校验、进程 runner、纯选择/合并函数和 owner-scoped runtime。异步启动或远程通知负责执行 helper，同步 `composePolicySettings()` 只读已发布快照；CLI 使用 host scope，SDK 使用 `sdkQueryScope`，避免 timer/output 跨 query 泄漏。

**Tech Stack:** Bun、TypeScript、Zod、execa、Node.js `AsyncLocalStorage`、现有 settings/MDM/remote-managed SDK 基础设施。

## Global Constraints

- 目标 worktree：`/Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0`；分支 `worktree-upstream-config-b0`；复用 PR #17，不新建 stacked PR，不合并 main。
- 以 2.1.311 为行为基线；默认 timeout `10000`、最低 `1000`，refresh 为 `0` 或至少 `60000`，stdout/stderr 各限 `1048576` bytes。
- 不在同步 settings getter 中 spawn/await；不写临时 managed-settings 文件，不新增第二套通用 settings parser。
- 单数 `policyHelper` 仅从 plist/HKLM/file 读取；remote/HKCU/SDK parent/CLI parent 中的 helper 配置不执行。
- helper/default 输出含 `managedSettings` 时禁止 parent 合并；payload 中 `policyHelper`/`policyHelpers` 必须剥离。
- 不访问真实 API、企业 MDM、远程 managed 服务端、真实账号或 live SSH/tmux；测试只用隔离临时目录、fake loader、离线 remote cache、本地 mock 和可执行 double。
- 不修改四个未跟踪 `fixtures/token-count-*.json`，不提交真实 HOME、凭据、token、上游二进制或完整上游文档。
- 每个生产变更先观察真实 RED，再最小 GREEN；不得 mock 掉被测 policy，不得用 skip 或放宽断言制造通过。
- `bun run test` 以进程退出码和无 `Failed test files` 判定，不能只看 tail；typecheck/build/integration/design/final/roadmap 均须 exit 0。
- spec/coverage/manifest/INDEX 保持 draft，独立 whole-branch 终审通过并获用户最终批准后才改矩阵和 approved 状态。
- 最终只更新四个单数矩阵条目，目标 **103 aligned / 610 ignored / 8 blocked / 10 excluded**；`implementation-roadmap.origin.json` 的 620 IDs 不变。
- 提交结尾使用 `Co-Authored-By: Kimi <noreply@anthropic.com>`；不 push，直到 Task 7 的最终批准门禁通过。

---

### Task 1: Policy helper 配置、路径、envelope 与静态 payload 校验

**Files:**
- Create: `src/utils/settings/policyHelperConfig.ts`
- Modify: `src/utils/settings/types.ts:255-310`
- Test: `tests/policyHelperConfig.test.ts`

**Interfaces:**
- Consumes: 现有 `SettingsJson`、`SettingsSchema()`、`ValidationError`、`getPlatform()`。
- Produces: `HelperConfig`、`HelperOutput`、`HelperRunErrorCode`、`PolicyHelpersDocument`、`parseSingularPolicyHelper()`、`parsePolicyHelpers()`、`parsePolicyHelperEnvelope()`、`parseHelperManagedSettings()`、`validatePolicyHelperPath()`。

- [ ] **Step 1: 写配置与 payload 失败测试**

创建 `tests/policyHelperConfig.test.ts`：

```ts
import { describe, expect, test } from 'bun:test'
import {
  parsePolicyHelperEnvelope,
  parsePolicyHelpers,
  parseSingularPolicyHelper,
  validatePolicyHelperPath,
} from '../src/utils/settings/policyHelperConfig.ts'

describe('policyHelper config', () => {
  test('accepts singular defaults and rejects invalid values without throwing', () => {
    expect(parseSingularPolicyHelper({ path: '/opt/policy' })).toMatchObject({
      config: { path: '/opt/policy' },
      diagnostics: [],
    })
    for (const value of [
      '/opt/policy',
      { path: 'relative/policy' },
      { path: '/opt/./policy' },
      { path: '/opt/policy', timeoutMs: 999 },
      { path: '/opt/policy', refreshIntervalMs: 1 },
    ]) {
      const result = parseSingularPolicyHelper(value)
      expect(result.config).toBeNull()
      expect(result.diagnostics.length).toBeGreaterThan(0)
    }
  })

  test('selects platform-specific path rules', () => {
    expect(validatePolicyHelperPath('/opt/policy', 'linux', false)).toBeNull()
    expect(validatePolicyHelperPath('/proc/self/fd/1', 'linux', false)).toContain('kernel')
    expect(validatePolicyHelperPath('C:\\Policy\\run.exe', 'windows', false)).toBeNull()
    expect(validatePolicyHelperPath('C:\\Policy\\run.ps1', 'windows', false)).toContain('.exe')
    expect(validatePolicyHelperPath('C:\\Policy\\run.ps1', 'windows', true, true)).toBeNull()
    expect(validatePolicyHelperPath('\\\\server\\share\\run.exe', 'windows', true, true)).toContain('remote')
  })

  test('parses per-OS entries and salvages valid static payloads', () => {
    const result = parsePolicyHelpers({
      linux: {
        path: '/opt/policy',
        retries: 99,
        onFailure: 'invalid-value',
        outputBehavior: 'merge',
        defaultSettings: { permissions: { deny: ['Read(.env)'] } },
      },
      windows: { script: 'Write-Output 1' },
      default: { cleanupPeriodDays: 7 },
    })
    expect(result.entries.linux).toMatchObject({
      path: '/opt/policy',
      retries: 5,
      onFailure: 'refuse',
      outputBehavior: 'merge',
    })
    expect(result.entries.windows).toBeUndefined()
    expect(result.defaultPayload?.settings).toEqual({ cleanupPeriodDays: 7 })
    expect(result.diagnostics.some(d => d.path === 'policyHelpers.windows')).toBe(true)
  })

  test('rejects recursive payloads and validates the complete envelope', () => {
    expect(parsePolicyHelperEnvelope('{"permissions":{"deny":["Bash"]}}')).toMatchObject({
      output: {},
    })
    expect(parsePolicyHelperEnvelope('[]').error?.code).toBe('parse_failed')
    expect(parsePolicyHelperEnvelope('{"managedSettings":[]}').error?.code).toBe('schema_rejected')
    expect(parsePolicyHelperEnvelope(JSON.stringify({
      managedSettings: {
        policyHelper: { path: '/opt/recursive' },
        permissions: { deny: ['Bash'] },
      },
      claudeMd: 'managed instructions',
      appendSystemPrompt: 'extra',
    }))).toMatchObject({
      output: {
        managedSettings: { permissions: { deny: ['Bash'] } },
        claudeMd: 'managed instructions',
        appendSystemPrompt: 'extra',
      },
    })
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperConfig.test.ts`
Expected: exit 1，导入 `policyHelperConfig.ts` 不存在；不是类型拼写错误。

- [ ] **Step 3: 实现配置与 payload 校验**

在 `SettingsSchema()` 顶层增加两个 raw 字段，使非法 helper 配置不会先被通用 schema 静默剥离：

```ts
policyHelper: z.unknown().optional(),
policyHelpers: z.unknown().optional(),
```

创建 `policyHelperConfig.ts`，公开以下精确类型与函数：

```ts
import path from 'node:path'
import { z } from 'zod/v4'
import { getPlatform } from '../platform.js'
import type { SettingsJson } from './types.js'
import { SettingsSchema } from './types.js'
import type { ValidationError } from './validation.js'

export const POLICY_HELPER_MAX_OUTPUT_BYTES = 1_048_576
export const POLICY_HELPER_DEFAULT_TIMEOUT_MS = 10_000
export const POLICY_HELPER_OS_KEYS = ['macos', 'linux', 'windows', 'wsl'] as const
export type PolicyHelperOsKey = (typeof POLICY_HELPER_OS_KEYS)[number]
export type HelperRunErrorCode =
  | 'bad_path' | 'not_a_file' | 'interpreter_unavailable' | 'exit_nonzero'
  | 'timed_out' | 'oversize' | 'parse_failed' | 'envelope_invalid'
  | 'schema_rejected' | 'aborted'
export type HelperDiagnostic = ValidationError & {
  startupFatal?: boolean
  statusOnly?: boolean
}
export type HelperConfig = {
  path?: string
  script?: string
  interpreter?: 'sh' | 'pwsh'
  timeoutMs?: number
  refreshIntervalMs?: number
  retries?: number
  outputBehavior?: 'replace' | 'merge'
  onFailure?: 'continue' | 'refuse'
}
export type HelperOutput = {
  managedSettings?: SettingsJson
  claudeMd?: string
  appendSystemPrompt?: string
}
export type StaticPolicyPayload = {
  sourceField: string
  settings: SettingsJson
  mergesOutput: boolean
  warnings: HelperDiagnostic[]
}
export type HelperEntry = HelperConfig & { defaultSettings?: StaticPolicyPayload }
export type PolicyHelpersDocument = {
  entries: Partial<Record<PolicyHelperOsKey, HelperEntry>>
  defaultPayload?: StaticPolicyPayload
  diagnostics: HelperDiagnostic[]
}
export type HelperParseFailure = {
  error: { code: HelperRunErrorCode; message: string }
  output?: never
}
export type HelperParseSuccess = { output: HelperOutput; error?: never }

export function validatePolicyHelperPath(
  value: string,
  platform: PolicyHelperOsKey,
  fromPerOs = false,
  remote = false,
): string | null {
  const windows = platform === 'windows'
  if (value.length === 0 || value.length > 1024 || /[\p{Cc}\p{Cf}  ]/u.test(value)) {
    return 'path must not contain control, separator, or invisible characters'
  }
  const api = windows ? path.win32 : path.posix
  if (!api.isAbsolute(value)) return 'path must be absolute'
  if (api.normalize(value) !== value) return 'path must be in normalized form'
  if (windows) {
    if (value.startsWith('\\\\?\\') || /^[A-Za-z]:[^\\/]/.test(value)) {
      return 'path must be drive-qualified and normalized'
    }
    const suffix = fromPerOs ? /\.(exe|ps1)$/i : /\.exe$/i
    if (!suffix.test(value)) return `path must end in ${fromPerOs ? '.exe or .ps1' : '.exe'}`
    if (value.slice(2).split(/[\\/]/).some(part => /[.:]$|[ ]$/.test(part))) {
      return 'path contains an invalid Windows component'
    }
    if (remote && value.startsWith('\\\\')) return 'remote helper path must not be UNC'
  } else {
    if (/^\/(proc|dev\/fd|net|Network\/Servers|\.vol|\.file|\.nofollow|\.resolve)(\/|$)/.test(value)) {
      return remote
        ? 'remote helper path must not use a network or kernel magic-link root'
        : 'path must not use a network automount or kernel magic-link root'
    }
  }
  return null
}
```

同文件实现以下解析规则，所有返回对象都 clone，不能 alias 输入：

```ts
const singularSchema = z.object({
  path: z.string(),
  timeoutMs: z.number().int().min(1000).optional(),
  refreshIntervalMs: z.union([z.literal(0), z.number().int().min(60000)]).optional(),
}).strip()

export function parseSingularPolicyHelper(input: unknown): {
  config: HelperConfig | null
  diagnostics: HelperDiagnostic[]
} {
  const parsed = singularSchema.safeParse(input)
  if (!parsed.success) {
    return { config: null, diagnostics: [{ path: 'policyHelper', message: parsed.error.issues[0]?.message ?? 'invalid policyHelper' }] }
  }
  const pathError = validatePolicyHelperPath(parsed.data.path, getPlatform())
  if (pathError) {
    return { config: null, diagnostics: [{ path: 'policyHelper.path', message: pathError }] }
  }
  return { config: { ...parsed.data }, diagnostics: [] }
}
```

`parsePolicyHelpers()` 对每个 OS entry 执行同一 `HelperEntrySchema`：`path` 与 `script` 二选一、`script` 与 `interpreter` 成对、path/script/defaultSettings 至少一个；`retries` 为整数 `min(0).transform(v => Math.min(v, 5))`；`onFailure` 非 `continue/refuse` 时输出 `refuse` 并诊断；`outputBehavior` 仅 `replace/merge`。script 检查长度 1–65536、无 NUL、无 lone surrogate，Windows 仅 ASCII。entry 的 path 用 `validatePolicyHelperPath(value, osKey, true)`。

静态 payload 必须先递归 clone，再删除 `policyHelper`/`policyHelpers`，再拒绝 entry 字段、envelope 字段和嵌套 OS map，最后用 `SettingsSchema().safeParse()` 校验。非法 OS-admin payload 返回 `startupFatal:true`；remote 由调用方转成 status warning。核心实现如下：

```ts
const entrySchema = z.object({
  path: z.string().optional(),
  script: z.string().min(1).max(65536).optional(),
  interpreter: z.enum(['sh', 'pwsh']).optional(),
  timeoutMs: z.number().int().min(1000).optional(),
  refreshIntervalMs: z.union([z.literal(0), z.number().int().min(60000)]).optional(),
  retries: z.number().int().min(0).transform(value => Math.min(value, 5)).optional(),
  outputBehavior: z.enum(['replace', 'merge']).optional(),
  onFailure: z.enum(['continue', 'refuse']).optional(),
  defaultSettings: z.unknown().optional(),
}).strip().superRefine((entry, context) => {
  if (entry.path !== undefined && entry.script !== undefined) context.addIssue({ code: 'custom', message: 'exactly one of path/script must be configured' })
  if ((entry.script === undefined) !== (entry.interpreter === undefined)) context.addIssue({ code: 'custom', message: 'script and interpreter must be configured together' })
  if (entry.path === undefined && entry.script === undefined && entry.defaultSettings === undefined) context.addIssue({ code: 'custom', message: 'entry must carry a helper and/or defaultSettings' })
  if (entry.script !== undefined) {
    if (entry.script.includes('\0') || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/.test(entry.script)) context.addIssue({ code: 'custom', message: 'script must be valid UTF-8 without NUL or lone surrogates' })
  }
})

function parseStaticPayload(
  input: unknown,
  sourceField: string,
  mergesOutput: boolean,
): StaticPolicyPayload | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: `${sourceField} must be a managed-settings object` }
  const clone = structuredClone(input) as Record<string, unknown>
  for (const key of ['policyHelper', 'policyHelpers', 'managedSettings', 'appendSystemPrompt']) delete clone[key]
  for (const key of ['path', 'script', 'interpreter', 'outputBehavior', 'onFailure', 'retries', 'timeoutMs', 'refreshIntervalMs', 'defaultSettings', 'macos', 'linux', 'windows', 'wsl', 'default']) {
    if (key in clone) return { error: `${sourceField} must not contain ${key}` }
  }
  const parsed = SettingsSchema().safeParse(clone)
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'invalid static payload' }
  return { sourceField, settings: parsed.data, mergesOutput, warnings: [] }
}

export function parsePolicyHelpers(input: unknown): PolicyHelpersDocument {
  const result: PolicyHelpersDocument = { entries: {}, diagnostics: [] }
  if (input === undefined || input === null) return result
  if (typeof input !== 'object' || Array.isArray(input)) {
    result.diagnostics.push({ path: 'policyHelpers', message: 'expected an OS entry map', startupFatal: true })
    return result
  }
  const raw = input as Record<string, unknown>
  for (const key of POLICY_HELPER_OS_KEYS) {
    const value = raw[key]
    if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const rawEntry = value as Record<string, unknown>
    if (rawEntry.onFailure !== undefined && rawEntry.onFailure !== 'continue' && rawEntry.onFailure !== 'refuse') {
      result.diagnostics.push({ path: `policyHelpers.${key}.onFailure`, message: 'invalid value; treating as refuse', severity: 'warning' })
    }
    const parsed = entrySchema.safeParse({ ...rawEntry, onFailure: rawEntry.onFailure === 'continue' ? 'continue' : rawEntry.onFailure === 'refuse' ? 'refuse' : rawEntry.onFailure === undefined ? undefined : 'refuse' })
    const outputBehaviorValid = rawEntry.outputBehavior === undefined || rawEntry.outputBehavior === 'replace' || rawEntry.outputBehavior === 'merge'
    const staticResult = rawEntry.defaultSettings === undefined || !outputBehaviorValid
      ? undefined
      : parseStaticPayload(rawEntry.defaultSettings, `policyHelpers.${key}.defaultSettings`, rawEntry.outputBehavior === 'merge')
    if (staticResult && 'error' in staticResult) {
      result.diagnostics.push({ path: `policyHelpers.${key}.defaultSettings`, message: staticResult.error, startupFatal: true })
    }
    if (!parsed.success) {
      result.diagnostics.push({ path: `policyHelpers.${key}`, message: parsed.error.issues[0]?.message ?? 'invalid helper entry', startupFatal: true })
      if (staticResult && !('error' in staticResult)) result.entries[key] = { defaultSettings: staticResult }
      continue
    }
    if (parsed.data.path) {
      const pathError = validatePolicyHelperPath(parsed.data.path, key, true)
      if (pathError) {
        result.diagnostics.push({ path: `policyHelpers.${key}.path`, message: pathError, startupFatal: true })
        if (staticResult && !('error' in staticResult)) result.entries[key] = { defaultSettings: staticResult }
        continue
      }
    }
    if (key === 'windows' && parsed.data.script && /[^\x00-\x7F]/.test(parsed.data.script)) {
      result.diagnostics.push({ path: `policyHelpers.${key}.script`, message: 'script must be ASCII-only on Windows', startupFatal: true })
      continue
    }
    const { defaultSettings: _rawPayload, ...config } = parsed.data
    result.entries[key] = {
      ...config,
      ...(staticResult && !('error' in staticResult) ? { defaultSettings: staticResult } : {}),
    }
  }
  if (raw.default !== undefined && raw.default !== null) {
    const fallback = parseStaticPayload(raw.default, 'policyHelpers.default', false)
    if ('error' in fallback) result.diagnostics.push({ path: 'policyHelpers.default', message: fallback.error, startupFatal: true })
    else result.defaultPayload = fallback
  }
  return result
}
```

```ts
export function parseHelperManagedSettings(
  input: unknown,
  sourceField: string,
): { settings: SettingsJson; warnings: HelperDiagnostic[] } | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: `${sourceField} must be a settings object` }
  }
  const clone = structuredClone(input) as Record<string, unknown>
  const warnings: HelperDiagnostic[] = []
  for (const key of ['policyHelper', 'policyHelpers']) {
    if (key in clone) {
      delete clone[key]
      warnings.push({ path: sourceField, message: `stripped ${key} (no recursion)`, severity: 'warning' })
    }
  }
  const parsed = SettingsSchema().safeParse(clone)
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'invalid settings' }
  return { settings: parsed.data, warnings }
}

export function parsePolicyHelperEnvelope(stdout: string): HelperParseSuccess | HelperParseFailure {
  let raw: unknown
  try { raw = JSON.parse(stdout) } catch {
    return { error: { code: 'parse_failed', message: 'stdout is not a JSON object' } }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: { code: 'parse_failed', message: 'stdout is not a JSON object' } }
  }
  const envelope = z.object({
    managedSettings: z.unknown().optional(),
    claudeMd: z.string().optional(),
    appendSystemPrompt: z.string().optional(),
  }).strip().safeParse(raw)
  if (!envelope.success) {
    return { error: { code: 'envelope_invalid', message: envelope.error.message } }
  }
  const output: HelperOutput = {}
  if (envelope.data.managedSettings !== undefined) {
    const parsed = parseHelperManagedSettings(envelope.data.managedSettings, 'policyHelper')
    if ('error' in parsed) return { error: { code: 'schema_rejected', message: parsed.error } }
    output.managedSettings = parsed.settings
  }
  if (envelope.data.claudeMd !== undefined) output.claudeMd = envelope.data.claudeMd
  if (envelope.data.appendSystemPrompt !== undefined) output.appendSystemPrompt = envelope.data.appendSystemPrompt
  return { output }
}
```

- [ ] **Step 4: 观察 GREEN 与类型检查**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperConfig.test.ts tests/wp1ManagedSettingsCompose.test.ts tests/wp1ParentManagedSettings.test.ts`
Expected: 全部 PASS、0 fail。

Run: `bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck`
Expected: exit 0。

- [ ] **Step 5: 提交**

```bash
git add src/utils/settings/policyHelperConfig.ts src/utils/settings/types.ts tests/policyHelperConfig.test.ts
git commit -m "Add policy helper configuration contracts" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 2: 进程执行、共享 timeout、输出上限与重试

**Files:**
- Create: `src/utils/settings/policyHelperRunner.ts`
- Test: `tests/policyHelperRunner.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `HelperConfig`、`HelperOutput`、`HelperRunErrorCode`、`parsePolicyHelperEnvelope()`、`validatePolicyHelperPath()`。
- Produces: `runPolicyHelper()`、`PolicyHelperRunResult`、`PolicyHelperRunnerOptions`、`policyHelperRetryDelay()`。

- [ ] **Step 1: 写真实可执行 double 的失败测试**

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runPolicyHelper } from '../src/utils/settings/policyHelperRunner.ts'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))) })
async function helper(body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'policy-helper-'))
  dirs.push(dir)
  const file = join(dir, 'helper')
  await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 })
  await chmod(file, 0o700)
  return file
}

describe('policyHelper runner', () => {
  test('runs with no args, version env, POSIX root cwd, and parses envelope', async () => {
    const file = await helper('printf \'{"managedSettings":{"cleanupPeriodDays":7},"appendSystemPrompt":"extra"}\'')
    const result = await runPolicyHelper({ path: file }, { fromPerOs: false })
    expect(result).toMatchObject({
      output: { managedSettings: { cleanupPeriodDays: 7 }, appendSystemPrompt: 'extra' },
      attempts: 1,
    })
  })

  test('distinguishes timeout, nonzero exit, oversize, and invalid schema', async () => {
    const slow = await helper('sleep 2')
    expect((await runPolicyHelper({ path: slow, timeoutMs: 1000 }, { fromPerOs: false })).error?.code).toBe('timed_out')
    const failing = await helper('printf failure >&2; exit 3')
    expect((await runPolicyHelper({ path: failing }, { fromPerOs: false })).error).toMatchObject({ code: 'exit_nonzero' })
    const large = await helper('head -c 1048577 /dev/zero')
    expect((await runPolicyHelper({ path: large }, { fromPerOs: false })).error?.code).toBe('oversize')
    const invalid = await helper('printf \'{"managedSettings":[]}\'')
    expect((await runPolicyHelper({ path: invalid }, { fromPerOs: false })).error?.code).toBe('schema_rejected')
  })

  test('retries only execution failures and preserves attempts', async () => {
    const file = await helper('if [ ! -f "$0.count" ]; then : > "$0.count"; exit 1; fi; printf \'{}\'')
    const result = await runPolicyHelper(
      { path: file, retries: 1 },
      { fromPerOs: true, sleep: async () => {} },
    )
    expect(result).toMatchObject({ output: {}, attempts: 2 })
  })

  test('inline sh reads stdin without writing a script file', async () => {
    const result = await runPolicyHelper(
      { script: 'printf \'{"appendSystemPrompt":"inline"}\'', interpreter: 'sh' },
      { fromPerOs: true },
    )
    expect(result).toMatchObject({ output: { appendSystemPrompt: 'inline' }, attempts: 1 })
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperRunner.test.ts`
Expected: exit 1，`policyHelperRunner.ts` 不存在。

- [ ] **Step 3: 实现 runner**

创建 `policyHelperRunner.ts`。使用 execa 的 `timedOut` 和 `isMaxBuffer` 字段，不能用字符串猜 timeout。stat 与执行共享 budget；retry 只覆盖指定代码。

```ts
import { execa } from 'execa'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  POLICY_HELPER_DEFAULT_TIMEOUT_MS,
  POLICY_HELPER_MAX_OUTPUT_BYTES,
  parsePolicyHelperEnvelope,
  validatePolicyHelperPath,
  type HelperConfig,
  type HelperOutput,
  type HelperRunErrorCode,
} from './policyHelperConfig.js'
import { logForDebugging } from '../debug.js'
import { getPlatform } from '../platform.js'

export type PolicyHelperRunResult = {
  output?: HelperOutput
  attempts: number
  error?: { code: HelperRunErrorCode; message: string }
}
export type PolicyHelperRunnerOptions = {
  fromPerOs: boolean
  remote?: boolean
  signal?: AbortSignal
  isCurrent?: () => boolean
  sleep?: (ms: number) => Promise<void>
  env?: NodeJS.ProcessEnv
}
export function policyHelperRetryDelay(attempt: number, random = Math.random()): number {
  const exponential = Math.min(4000, 500 * 2 ** attempt)
  return Math.max(250, Math.floor(exponential * (0.5 + random)))
}
function retryable(code: HelperRunErrorCode): boolean {
  return code === 'exit_nonzero' || code === 'timed_out' || code === 'not_a_file' || code === 'interpreter_unavailable'
}
function abortError(): { code: HelperRunErrorCode; message: string } {
  return { code: 'aborted', message: 'policy helper execution was cancelled' }
}

export async function runPolicyHelper(
  config: HelperConfig,
  options: PolicyHelperRunnerOptions,
): Promise<PolicyHelperRunResult> {
  const retries = Math.min(config.retries ?? 0, 5)
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    if (options.signal?.aborted || options.isCurrent?.() === false) return { attempts: attempt, error: abortError() }
    const result = await runAttempt(config, options)
    if (!result.error) return { ...result, attempts: attempt }
    if (attempt > retries || !retryable(result.error.code) || options.isCurrent?.() === false) {
      return { ...result, attempts: attempt }
    }
    await sleep(policyHelperRetryDelay(attempt - 1))
  }
  throw new Error('unreachable')
}

async function runAttempt(config: HelperConfig, options: PolicyHelperRunnerOptions): Promise<Omit<PolicyHelperRunResult, 'attempts'>> {
  const platform = getPlatform()
  if (!options.fromPerOs && config.script !== undefined) {
    return { error: { code: 'bad_path', message: 'inline scripts are not supported on singular policyHelper' } }
  }
  if (config.path) {
    const pathError = validatePolicyHelperPath(config.path, platform, options.fromPerOs, options.remote === true)
    if (pathError) return { error: { code: 'bad_path', message: pathError } }
  }
  const timeoutMs = config.timeoutMs ?? POLICY_HELPER_DEFAULT_TIMEOUT_MS
  const started = performance.now()
  let plan: { file: string; args: string[]; input?: string }
  if (config.script !== undefined) {
    if (config.interpreter === 'sh') {
      plan = { file: '/bin/sh', args: ['-s'], input: config.script }
    } else {
      const interpreter = resolvePwshPath()
      if (!interpreter) return { error: { code: 'interpreter_unavailable', message: 'pwsh is unavailable at its fixed install locations' } }
      plan = { file: interpreter, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-'], input: config.script }
    }
  } else if (process.platform === 'win32' && config.path?.toLowerCase().endsWith('.ps1')) {
    const interpreter = resolvePwshPath()
    if (!interpreter) return { error: { code: 'interpreter_unavailable', message: 'pwsh is unavailable at its fixed install locations' } }
    plan = { file: interpreter, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', config.path], input: undefined }
  } else {
    plan = { file: config.path!, args: [], input: undefined }
  }
  if (config.script === undefined) {
    try {
      const info = await withTimeout(stat(plan.file), timeoutMs, options.signal)
      if (!info.isFile()) return { error: { code: 'not_a_file', message: `path is not a regular file: ${plan.file}` } }
    } catch (error) {
      return { error: { code: 'not_a_file', message: `cannot stat path: ${error instanceof Error ? error.message : String(error)}` } }
    }
  }
  const remaining = Math.max(1, Math.ceil(timeoutMs - (performance.now() - started)))
  const cwd = process.platform === 'win32' ? dirname(plan.file) : '/'
  const result = await execa(plan.file, plan.args, {
    cwd,
    env: {
      ...(options.remote
        ? sanitizeRemoteHelperEnvironment(options.env ?? process.env)
        : (options.env ?? process.env)),
      CLAUDE_CODE_VERSION: '2.1.311',
    },
    extendEnv: false,
    timeout: remaining,
    maxBuffer: POLICY_HELPER_MAX_OUTPUT_BYTES + 1,
    reject: false,
    cancelSignal: options.signal,
    stdin: plan.input === undefined ? 'ignore' : 'pipe',
    input: plan.input,
  })
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  if (stderr) logForDebugging(`policyHelper stderr: ${stderr}`)
  if (result.isMaxBuffer) {
    const stream = stderr.length > stdout.length ? 'stderr' : 'stdout'
    return { error: { code: 'oversize', message: `${stream} exceeded ${POLICY_HELPER_MAX_OUTPUT_BYTES} bytes` } }
  }
  if (result.timedOut) return { error: { code: 'timed_out', message: `timed out after ${timeoutMs}ms` } }
  if (result.isCanceled) return { error: abortError() }
  if (result.exitCode !== 0) {
    return { error: { code: 'exit_nonzero', message: `exited with code ${result.exitCode ?? 1}: ${stderr || stdout || result.shortMessage || ''}` } }
  }
  const parsed = parsePolicyHelperEnvelope(stdout)
  if (parsed.error) return { error: parsed.error }
  return { output: parsed.output }
}

function resolvePwshPath(): string | null {
  const candidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe',
  ]
  return candidates.find(candidate => existsSync(candidate)) ?? null
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
```

Windows `pwsh` 使用固定安装路径解析函数，不从 PATH 查找；Linux/macOS/WSL 仅允许 `sh`。remote 环境净化函数在本文件完整实现并配单测：

```ts
const REMOTE_SECRET_NAME = /(TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|API_KEY|SESSION_KEY|PRIVATE_KEY)/i
export function sanitizeRemoteHelperEnvironment(
  input: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const output: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(input)) {
    if (REMOTE_SECRET_NAME.test(key)) continue
    if (key === 'PATH' || key === 'PSModulePath') continue
    output[key] = value
  }
  output.PATH = process.platform === 'win32'
    ? 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0'
    : '/usr/local/bin:/usr/bin:/bin'
  output.LC_ALL = 'C'
  output.GIT_CONFIG_NOSYSTEM = '1'
  output.PYTHONNOUSERSITE = '1'
  return output
}
```

测试调用 `sanitizeRemoteHelperEnvironment({ ANTHROPIC_API_KEY: 'placeholder', AWS_SECRET_ACCESS_KEY: 'placeholder', LC_ALL: 'C.UTF-8', HOME: '/tmp' })`，断言两个 secret key 不存在、`HOME === '/tmp'`、`LC_ALL === 'C'`。测试值只用 placeholder，不读取或输出真实环境值。

- [ ] **Step 4: 观察 GREEN**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperRunner.test.ts tests/policyHelperConfig.test.ts`
Expected: 全部 PASS；无 Failed test files。

Run: `bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck`
Expected: exit 0。

- [ ] **Step 5: 提交**

```bash
git add src/utils/settings/policyHelperRunner.ts tests/policyHelperRunner.test.ts
git commit -m "Add policy helper process runner" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 3: OS entry 选择、静态 fallback 与 replace/merge 合成

**Files:**
- Create: `src/utils/settings/policyHelperSelection.ts`
- Test: `tests/policyHelperCompose.test.ts`

**Interfaces:**
- Consumes: Task 1 类型和解析函数。
- Produces: `PolicyHelperSource`、`PolicyHelperBaseDocument`、`PolicyHelperSelection`、`selectPolicyHelper()`、`mergeHelperManagedSettings()`。

- [ ] **Step 1: 写选择与 merge 失败测试**

```ts
import { describe, expect, test } from 'bun:test'
import { mergeHelperManagedSettings, selectPolicyHelper } from '../src/utils/settings/policyHelperSelection.ts'

describe('policy helper selection', () => {
  test('uses OS entry, then static default, then singular', () => {
    const base = { source: 'file' as const, settings: {
      policyHelpers: {
        linux: { path: '/opt/linux', defaultSettings: { cleanupPeriodDays: 10 } },
        macos: { path: '/opt/macos' },
      },
      policyHelper: { path: '/opt/singular' },
    }, verified: true, approved: true }
    expect(selectPolicyHelper(base, 'linux')).toMatchObject({ kind: 'helper', entryKey: 'linux', fromPerOs: true })
    expect(selectPolicyHelper(base, 'wsl')).toMatchObject({ kind: 'helper', entryKey: 'linux', fromPerOs: true })
    expect(selectPolicyHelper(base, 'windows')).toMatchObject({ kind: 'helper', entryKey: 'policyHelper', fromPerOs: false })
  })

  test('uses a static payload before singular when no OS helper exists', () => {
    const result = selectPolicyHelper({ source: 'file', settings: {
      policyHelpers: { default: { permissions: { deny: ['Bash'] } } },
      policyHelper: { path: '/opt/singular' },
    }, verified: true, approved: true }, 'linux')
    expect(result).toMatchObject({ kind: 'default', serving: 'default' })
  })

  test('ignores non-admin singular configuration', () => {
    for (const source of ['hkcu', 'parent', 'remote'] as const) {
      expect(selectPolicyHelper({ source, settings: { policyHelper: { path: '/opt/no' } }, verified: true, approved: true }, 'linux')).toBeNull()
    }
  })
})

describe('mergeHelperManagedSettings', () => {
  test('uses helper scalar/object values and unions ordinary arrays', () => {
    expect(mergeHelperManagedSettings(
      { permissions: { deny: ['Read'], allow: ['Bash'] }, cleanupPeriodDays: 30 },
      { permissions: { deny: ['Bash'] }, cleanupPeriodDays: 7 },
    )).toEqual({ permissions: { deny: ['Read', 'Bash'], allow: ['Bash'] }, cleanupPeriodDays: 7 })
  })

  test('keeps helper whole values for restrictions and strips recursive keys', () => {
    const result = mergeHelperManagedSettings(
      { availableModels: ['a', 'b'], fallbackModel: ['base'], policyHelpers: { linux: { path: '/bad' } } },
      { availableModels: ['c'], fallbackModel: ['helper'], policyHelper: { path: '/bad' } },
    )
    expect(result).toEqual({ availableModels: ['c'], fallbackModel: ['helper'] })
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperCompose.test.ts`
Expected: exit 1，selection 模块不存在。

- [ ] **Step 3: 实现纯选择与合成**

```ts
import mergeWith from 'lodash-es/mergeWith.js'
import { uniq } from '../array.js'
import type { SettingsJson } from './types.js'
import {
  parsePolicyHelpers,
  parseSingularPolicyHelper,
  type HelperConfig,
  type HelperDiagnostic,
  type StaticPolicyPayload,
} from './policyHelperConfig.js'

export type PolicyHelperSource = 'remote' | 'plist' | 'hklm' | 'file' | 'hkcu' | 'parent'
export type PolicyHelperBaseDocument = {
  source: PolicyHelperSource
  settings: SettingsJson
  verified: boolean
  approved: boolean
}
export type PolicyHelperSelection =
  | { kind: 'helper'; serving: 'helper'; entryKey: string; config: HelperConfig; fromPerOs: boolean; baseSettings: SettingsJson; fallback?: StaticPolicyPayload; diagnostics: HelperDiagnostic[] }
  | { kind: 'default'; serving: 'default'; entryKey: string; baseSettings: SettingsJson; fallback: StaticPolicyPayload; diagnostics: HelperDiagnostic[] }

export function selectPolicyHelper(
  document: PolicyHelperBaseDocument,
  platform: 'macos' | 'linux' | 'windows' | 'wsl',
): PolicyHelperSelection | null {
  if (document.source === 'hkcu' || document.source === 'parent') return null
  const raw = document.settings as Record<string, unknown>
  const plural = parsePolicyHelpers(raw.policyHelpers)
  const chain = platform === 'wsl' ? ['wsl', 'linux'] : [platform]
  for (const key of chain) {
    const entry = plural.entries[key as 'macos' | 'linux' | 'windows' | 'wsl']
    if (entry?.path || entry?.script) {
      return {
        kind: 'helper', serving: 'helper', entryKey: key, config: entry,
        fromPerOs: true, baseSettings: document.settings,
        fallback: entry.defaultSettings ?? plural.defaultPayload,
        diagnostics: plural.diagnostics,
      }
    }
  }
  for (const key of chain) {
    const entry = plural.entries[key as 'macos' | 'linux' | 'windows' | 'wsl']
    if (entry?.defaultSettings) {
      return { kind: 'default', serving: 'default', entryKey: key, baseSettings: document.settings, fallback: entry.defaultSettings, diagnostics: plural.diagnostics }
    }
  }
  if (plural.defaultPayload) {
    return { kind: 'default', serving: 'default', entryKey: 'default', baseSettings: document.settings, fallback: plural.defaultPayload, diagnostics: plural.diagnostics }
  }
  // Server-managed settings never execute the singular policyHelper key.
  if (document.source === 'remote') return null
  const singular = parseSingularPolicyHelper(raw.policyHelper)
  if (singular.config) {
    return { kind: 'helper', serving: 'helper', entryKey: 'policyHelper', config: singular.config, fromPerOs: false, baseSettings: document.settings, diagnostics: singular.diagnostics }
  }
  return null
}

const HELPER_WHOLE_PATHS = [
  'fallbackModel', 'forceLoginOrgUUID', 'gatewayInternalNetworks',
  'sandbox.filesystem.allowRead', 'sandbox.credentials.awsPairs', 'sandbox.ripgrep',
  'availableModels', 'allowedMcpServers', 'allowedProviders', 'strictKnownMarketplaces',
  'allowedChannelPlugins', 'allowedHttpHookUrls', 'httpHookAllowedEnvVars',
] as const

export function mergeHelperManagedSettings(base: SettingsJson, helper: SettingsJson): SettingsJson {
  const left = structuredClone(base) as Record<string, unknown>
  const right = structuredClone(helper) as Record<string, unknown>
  delete left.policyHelper
  delete left.policyHelpers
  delete right.policyHelper
  delete right.policyHelpers
  for (const path of HELPER_WHOLE_PATHS) {
    if (getPath(right, path) !== undefined) {
      const parts = path.split('.')
      let cursor: Record<string, unknown> | undefined = left
      for (const part of parts.slice(0, -1)) {
        const next = cursor?.[part]
        cursor = next && typeof next === 'object' && !Array.isArray(next) ? next as Record<string, unknown> : undefined
      }
      if (cursor) delete cursor[parts.at(-1)!]
    }
  }
  return mergeWith({}, left, right, (objValue: unknown, srcValue: unknown) => {
    if (Array.isArray(objValue) && Array.isArray(srcValue)) return uniq([...objValue, ...srcValue])
    return undefined
  }) as SettingsJson
}
```

在同文件定义以下 helper，不新增依赖：

```ts
function getPath(object: Record<string, unknown>, dottedPath: string): unknown {
  let current: unknown = object
  for (const part of dottedPath.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}
```

`selectPolicyHelper()` 必须忽略 raw `policyHelpers` 中的结构诊断并保留合法 static payload；startupFatal 是否拒绝由 Task 4 runtime 按来源处理。

- [ ] **Step 4: 观察 GREEN 与既有组合回归**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperCompose.test.ts tests/wp1ManagedSettingsCompose.test.ts tests/wp1ManagedParentLifecycle.test.ts`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add src/utils/settings/policyHelperSelection.ts tests/policyHelperCompose.test.ts
git commit -m "Add policy helper selection and composition" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 4: 快照 runtime、同步 composer 接入、刷新与 generation 清理

**Files:**
- Create: `src/utils/settings/policyHelperState.ts`
- Create: `src/utils/settings/policyHelperRuntime.ts`
- Modify: `src/utils/settings/managedSettingsRuntime.ts:48-126`
- Test: `tests/policyHelperRuntime.test.ts`

**Interfaces:**
- Consumes: Task 2 `runPolicyHelper()`、Task 3 selection/merge、现有 `getScopedStore()`、`resetSettingsCache()`。
- Produces: `runPolicyHelperPass()`、`getPolicyHelperSnapshot()`、`refreshPolicyHelper()`、`retirePolicyHelper()`、`disposePolicyHelper()`、`getPolicyHelperDiagnostics()`。

- [ ] **Step 1: 写快照、刷新与撤销失败测试**

使用 fake runner 和手动 scheduler，不等待真实 60 秒：

```ts
import { describe, expect, test } from 'bun:test'
import {
  disposePolicyHelper,
  getPolicyHelperSnapshot,
  refreshPolicyHelper,
  runPolicyHelperPass,
} from '../src/utils/settings/policyHelperRuntime.ts'
import { composePolicySettings } from '../src/utils/settings/managedSettingsRuntime.ts'
import { runWithParentSnapshot } from '../src/utils/sdkQueryScope.ts'

describe('policy helper runtime', () => {
  test('publishes replace output to synchronous composition without parent merge', async () => {
    const owner = {}
    await runWithParentSnapshot({ permissions: { deny: ['Parent'] } }, async () => {
      await runPolicyHelperPass({
        document: { source: 'file', settings: { policyHelper: { path: '/opt/helper' } }, verified: true, approved: true },
        platform: 'linux',
        runner: async () => ({ attempts: 1, output: { managedSettings: { permissions: { deny: ['Helper'] } } } }),
        schedule: false,
      }, owner)
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({ permissions: { deny: ['Helper'] } })
      expect(composePolicySettings().settings).toEqual({ permissions: { deny: ['Helper'] } })
      await disposePolicyHelper()
    })
  })

  test('keeps the last good output on refresh failure and replaces it on recovery', async () => {
    const owner = {}
    await runWithParentSnapshot(undefined, async () => {
      let fail = false
      const options = {
        document: { source: 'file' as const, settings: { policyHelper: { path: '/opt/helper', refreshIntervalMs: 60000 } }, verified: true, approved: true },
        platform: 'linux' as const,
        runner: async () => fail
          ? { attempts: 1, error: { code: 'exit_nonzero' as const, message: 'failed' } }
          : { attempts: 1, output: { managedSettings: { cleanupPeriodDays: 7 } } },
        schedule: false,
      }
      await runPolicyHelperPass(options, owner)
      fail = true
      await refreshPolicyHelper()
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({ cleanupPeriodDays: 7 })
      expect(getPolicyHelperSnapshot()?.lastFailure?.code).toBe('exit_nonzero')
      fail = false
      await refreshPolicyHelper()
      expect(getPolicyHelperSnapshot()?.lastFailure).toBeUndefined()
      await disposePolicyHelper()
    })
  })

  test('drops a late result after dispose instead of recreating the scope', async () => {
    const owner = {}
    await runWithParentSnapshot(undefined, async () => {
      let release!: (value: { attempts: number; output: { managedSettings: { cleanupPeriodDays: number } } }) => void
      const pending = runPolicyHelperPass({
        document: { source: 'file', settings: { policyHelper: { path: '/opt/helper' } }, verified: true, approved: true },
        platform: 'linux',
        runner: () => new Promise(resolve => { release = resolve }),
        schedule: false,
      }, owner)
      await disposePolicyHelper()
      release({ attempts: 1, output: { managedSettings: { cleanupPeriodDays: 99 } } })
      await expect(pending).rejects.toThrow('cancelled')
      expect(getPolicyHelperSnapshot()).toBeUndefined()
    })
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperRuntime.test.ts`
Expected: exit 1，runtime/state 模块不存在。

- [ ] **Step 3: 实现叶子状态与 runtime**

`policyHelperState.ts` 只存状态，不能 import runtime 或 settings.ts，避免循环：

```ts
import { getScopedStore } from '../sdkQueryScope.js'
import type { HelperConfig, HelperDiagnostic, HelperOutput, HelperRunErrorCode } from './policyHelperConfig.js'
import type { PolicyHelperSource } from './policyHelperSelection.js'

export type PolicyHelperSnapshot = {
  config: HelperConfig | null
  fromPerOs: boolean
  source: PolicyHelperSource
  entryKey: string
  serving: 'helper' | 'default'
  remote: boolean
  mergesOutput: boolean
  baseSettings: import('./types.js').SettingsJson
  output: HelperOutput
  warnings: HelperDiagnostic[]
  fallback?: import('./policyHelperConfig.js').StaticPolicyPayload
  lastFailure?: { code: HelperRunErrorCode; message: string }
}
export type PolicyHelperState = {
  snapshot?: PolicyHelperSnapshot
  generation: number
  refreshInFlight: boolean
  inFlight?: Promise<unknown>
  refreshTimer?: ReturnType<typeof setInterval>
  abortController?: AbortController
  defaultFailure?: { code: HelperRunErrorCode; message: string }
}
const STORE = Symbol('policy-helper-runtime')
export function getPolicyHelperState(): PolicyHelperState {
  return getScopedStore(STORE, () => ({ generation: 0, refreshInFlight: false }))
}
export function getPolicyHelperSnapshot(): PolicyHelperSnapshot | undefined {
  return getPolicyHelperState().snapshot
}
```

`policyHelperRuntime.ts` 使用 `runPolicyHelper()` 作为默认 runner，但允许注入相同签名。每次 pass 捕获 `state` 和 `generation`；apply 前必须同时满足 `getPolicyHelperState() === state && state.generation === generation && !signal.aborted`。`disposePolicyHelper()` 先增加 generation、清 timer、abort，再清 snapshot，旧 async continuation 不能重建状态。

公开：

```ts
export type PolicyHelperPassOptions = {
  document: PolicyHelperBaseDocument
  platform: 'macos' | 'linux' | 'windows' | 'wsl'
  runner?: typeof runPolicyHelper
  schedule?: boolean
  startsSession?: boolean
}
export class PolicyHelperRefusalError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'PolicyHelperRefusalError' }
}
export async function runPolicyHelperPass(options: PolicyHelperPassOptions, owner?: object): Promise<void>
export async function refreshPolicyHelper(): Promise<void>
export function retirePolicyHelper(reason: string): void
export async function disposePolicyHelper(): Promise<void>
export function getPolicyHelperDiagnostics(): {
  state: 'none' | 'ok' | 'refuse_pending' | 'unverified' | HelperRunErrorCode
  applied: 'none' | 'output' | 'fallback'
  entry?: { key: string; path?: string; script?: string }
  warnings: HelperDiagnostic[]
}
```

`runPolicyHelperPass()` 的核心实现如下；`publish()` 只写当前 state，不创建新的 owner store：

```ts
export async function runPolicyHelperPass(
  options: PolicyHelperPassOptions,
  _owner?: object,
): Promise<void> {
  const state = getPolicyHelperState()
  const generation = ++state.generation
  state.abortController?.abort()
  const controller = new AbortController()
  state.abortController = controller
  state.snapshot = undefined
  const selection = selectPolicyHelper(options.document, options.platform)
  if (!selection) {
    resetSettingsCache()
    return
  }
  if (selection.kind === 'default') {
    publish(null, selection, true)
    return
  }
  if (options.document.source === 'remote' && (!options.document.verified || !options.document.approved)) {
    resetSettingsCache()
    return
  }
  const runner = options.runner ?? runPolicyHelper
  const execution = runner(selection.config, {
    fromPerOs: selection.fromPerOs,
    remote: options.document.source === 'remote',
    signal: controller.signal,
    isCurrent: () => state.generation === generation,
  })
  state.inFlight = execution
  let result: Awaited<ReturnType<typeof runner>>
  try {
    result = await execution
  } finally {
    if (state.inFlight === execution) state.inFlight = undefined
  }
  if (state.generation !== generation || controller.signal.aborted) {
    throw new PolicyHelperRefusalError('aborted', 'policy helper execution was cancelled')
  }
  if (result.error) {
    if (selection.fallback) {
      publish(result.error, selection, true)
      return
    }
    const onFailure = selection.config.onFailure ?? (options.document.source === 'remote' ? 'continue' : 'refuse')
    if (onFailure === 'continue' || (options.document.source === 'remote' && options.startsSession === false)) {
      resetSettingsCache()
      return
    }
    throw new PolicyHelperRefusalError(result.error.code, result.error.message)
  }
  publish(null, selection, false, result.output)

  function publish(
    lastFailure: { code: HelperRunErrorCode; message: string } | null,
    selected: PolicyHelperSelection,
    servingFallback: boolean,
    output?: HelperOutput,
  ): void {
    if (state.generation !== generation || controller.signal.aborted) {
      throw new PolicyHelperRefusalError('aborted', 'policy helper execution was cancelled')
    }
    const fallback = selected.fallback
    const payload = output?.managedSettings ?? (servingFallback ? fallback?.settings : undefined)
    state.snapshot = {
      config: selected.kind === 'helper' ? selected.config : null,
      fromPerOs: selected.kind === 'helper' ? selected.fromPerOs : false,
      source: options.document.source,
      entryKey: selected.entryKey,
      serving: servingFallback || selected.kind === 'default' ? 'default' : 'helper',
      remote: options.document.source === 'remote',
      mergesOutput: selected.kind === 'default'
        ? selected.fallback.mergesOutput
        : servingFallback
          ? fallback?.mergesOutput === true || selected.config.outputBehavior === 'merge'
          : selected.config.outputBehavior === 'merge',
      baseSettings: selected.baseSettings,
      output: output ?? { managedSettings: payload },
      warnings: selected.diagnostics,
      fallback,
      lastFailure: lastFailure ?? undefined,
    }
    resetSettingsCache()
    scheduleRefresh(selected, generation)
  }
}
```

`scheduleRefresh()` 只在 config.refreshIntervalMs > 0 且 options.schedule !== false 时设置 timer；callback 捕获当前 state/generation，过期时直接返回。

`refreshPolicyHelper()` 使用当前 snapshot 的 config/baseSettings/source，不重新选择其他 entry；无 snapshot 或 refreshInFlight 时直接返回。执行期间 state identity 与 generation 必须不变。失败时如果 snapshot.serving 为 helper 且存在 fallback，则发布 fallback；若已经是 default 则保留 default；两种情况的 lastFailure 都保留，成功后才清除。`retirePolicyHelper()` 与 `disposePolicyHelper()` 都先递增 generation、clearInterval、abort，再清 snapshot；dispose 还等待当前 execution 的 finally 完成，不能留下 timer/subscription。

- remote helper entry 在 `!document.verified || !document.approved` 时不得调用 runner，只保留 `unverified`/`consent_missing` diagnostics；static default 是否可服务由 Task 6 的危险内容审批规则决定。
- 单数运行错误总是 throw `PolicyHelperRefusalError`。
- 复数有 fallback：发布 fallback，不 throw。
- 复数无 fallback：`onFailure ?? (document.source === 'remote' ? 'continue' : 'refuse')`；continue 不发布 helper output，refuse throw。`startsSession === false` 时 remote refusal 只记录 diagnostics，不 throw。
- 本机 `startupFatal` diagnostics throw；remote 转成 statusOnly warning。
- `schedule !== false` 且 config.refreshIntervalMs > 0 时建立 `unref()` timer；已有 refresh 时跳过重叠 tick。
- `apply()` 后调用 `resetSettingsCache()`，使当前 owner 的下一次同步读取使用新快照。

`managedSettingsRuntime.ts` 在常规 remote/MDM/file/parent 组合前读取快照：

```ts
const helperSnapshot = getPolicyHelperSnapshot()
if (helperSnapshot?.output.managedSettings !== undefined) {
  const helperPolicy = helperSnapshot.output.managedSettings
  errors.push(...helperSnapshot.warnings)
  return {
    settings: helperSnapshot.mergesOutput
      ? mergeHelperManagedSettings(helperSnapshot.baseSettings, helperPolicy)
      : structuredClone(helperPolicy),
    errors,
  }
}
```

该分支不得再套用 `withRemoteOrgPin()`，不得合并 parent。没有 `managedSettings` 的快照不进入该分支。

- [ ] **Step 4: 观察 GREEN 与 WP1-B 回归**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperRuntime.test.ts tests/policyHelperCompose.test.ts tests/wp1ManagedParentLifecycle.test.ts tests/wp1ManagedParentSdkLease.test.ts`
Expected: 全部 PASS。

Run: `bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck`
Expected: exit 0。

- [ ] **Step 5: 提交**

```bash
git add src/utils/settings/policyHelperState.ts src/utils/settings/policyHelperRuntime.ts src/utils/settings/managedSettingsRuntime.ts tests/policyHelperRuntime.test.ts
git commit -m "Add policy helper snapshot runtime" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 5: CLI 启动与新建会话快速路径接入

**Files:**
- Modify: `src/main.tsx:1307-1323`
- Modify: `src/entrypoints/cli.tsx:200-330`
- Modify: `src/utils/settings/managedSettingsRuntime.ts:128-148`
- Test: `tests/policyHelperCli.test.ts`

**Interfaces:**
- Consumes: Task 4 `runPolicyHelperPass()`、Task 3 `PolicyHelperBaseDocument`、现有 MDM loader 和 `getPolicySettingsOrigin()`。
- Produces: `runStartupPolicyHelperPass({ startsSession: boolean })`，供 CLI/SDK 共用；不新增 CLI flag。

- [ ] **Step 1: 写启动顺序和失败路径测试**

```ts
import { beforeEach, describe, expect, mock, test } from 'bun:test'

const events: string[] = []
const runPass = mock(async ({ startsSession }: { startsSession: boolean }) => {
  events.push(`helper:${startsSession}`)
})
const init = mock(async () => { events.push('init') })

mock.module('../src/utils/settings/policyHelperRuntime.js', () => ({
  runPolicyHelperPass: runPass,
}))
mock.module('../src/entrypoints/init.js', () => ({ init }))
mock.module('../src/utils/settings/policyHelperSources.js', () => ({
  getStartupPolicyHelperDocument: async () => ({
    source: 'file',
    settings: { policyHelper: { path: '/opt/helper' } },
    verified: true,
    approved: true,
  }),
}))
mock.module('../src/utils/settings/mdm/settings.js', () => ({
  ensureMdmSettingsLoaded: async () => {},
}))

describe('CLI policy helper startup', () => {
  beforeEach(() => { events.length = 0; runPass.mockClear(); init.mockClear() })

  test('runs after MDM/config-home setup and before init/policy consumers', async () => {
    const { runMainPreActionInitialization } = await import('../src/mainPolicyHelper.ts')
    await runMainPreActionInitialization()
    expect(events).toEqual(['helper:true', 'init'])
  })

  test('propagates startup refusal before init', async () => {
    runPass.mockRejectedValueOnce(new Error('policyHelper failed: timed out after 1000ms'))
    const { runMainPreActionInitialization } = await import('../src/mainPolicyHelper.ts')
    await expect(runMainPreActionInitialization()).rejects.toThrow('timed out after 1000ms')
    expect(init).not.toHaveBeenCalled()
  })

  test('does not run helper for version or status-only commands', async () => {
    const { shouldRunPolicyHelperForArgv } = await import('../src/mainPolicyHelper.ts')
    expect(shouldRunPolicyHelperForArgv(['--version'])).toBe(false)
    expect(shouldRunPolicyHelperForArgv(['daemon', 'status'])).toBe(false)
    expect(shouldRunPolicyHelperForArgv(['--bg', 'echo ok'])).toBe(true)
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperCli.test.ts`
Expected: exit 1，`mainPolicyHelper.ts` 不存在。

- [ ] **Step 3: 实现共享启动适配器并接入**

创建 `src/mainPolicyHelper.ts`：

```ts
import { init } from './entrypoints/init.js'
import { getPlatform } from './utils/platform.js'
import { ensureMdmSettingsLoaded } from './utils/settings/mdm/settings.js'
import { runPolicyHelperPass } from './utils/settings/policyHelperRuntime.js'
import { getStartupPolicyHelperDocument } from './utils/settings/policyHelperSources.js'

export function shouldRunPolicyHelperForArgv(argv: string[]): boolean {
  if (argv.length === 1 && ['--version', '-v', '-V'].includes(argv[0])) return false
  if (argv[0] === 'daemon' && ['status', 'ps', 'logs', 'kill'].includes(argv[1] ?? '')) return false
  return true
}

export async function runStartupPolicyHelperPass(startsSession = true): Promise<void> {
  await ensureMdmSettingsLoaded()
  const document = await getStartupPolicyHelperDocument()
  if (!document) return
  await runPolicyHelperPass({ document, platform: getPlatform(), startsSession }, undefined)
}

export async function runMainPreActionInitialization(): Promise<void> {
  await runStartupPolicyHelperPass(true)
  await init()
}
```

在 `managedSettingsRuntime.ts` 导出不改变语义的适配器：

```ts
export function getFileManagedSettingsForPolicyHelper(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  return getFileManagedSettings()
}
```

新增 `policyHelperSources.ts`，完整实现来源选择：

```ts
import { getRemoteManagedSettingsSyncFromCache } from '../../services/remoteManagedSettings/syncCacheState.js'
import { getPlatform } from '../platform.js'
import { getMdmSettings } from './mdm/settings.js'
import { getFileManagedSettingsForPolicyHelper } from './managedSettingsRuntime.js'
import type { PolicyHelperBaseDocument } from './policyHelperSelection.js'
import type { SettingsJson } from './types.js'

function carriesPolicy(settings: SettingsJson): boolean {
  return Object.keys(settings).some(key => key !== 'managedSourcesBehavior' && key !== 'wslInheritsWindowsSettings')
}

export async function getStartupPolicyHelperDocument(): Promise<PolicyHelperBaseDocument | null> {
  const remote = getRemoteManagedSettingsSyncFromCache()
  if (remote && carriesPolicy(remote)) {
    return { source: 'remote', settings: remote, verified: false, approved: false }
  }
  const mdm = getMdmSettings().settings
  if (carriesPolicy(mdm)) {
    return {
      source: getPlatform() === 'macos' ? 'plist' : 'hklm',
      settings: mdm,
      verified: true,
      approved: true,
    }
  }
  const file = getFileManagedSettingsForPolicyHelper().settings
  if (file && carriesPolicy(file)) {
    return { source: 'file', settings: file, verified: true, approved: true }
  }
  return null
}
```

HKCU 和 parent  deliberately 没有返回分支；损坏 managed 文件继续由现有 diagnostics 处理，不能转成空 policy。

`main.tsx` 用 `runMainPreActionInitialization()` 替换原 `await init()`；`cli.tsx` 对新建 BG/tmux/worktree/SSH 会话在 hooks/副作用前调用 `runStartupPolicyHelperPass(true)`。`remote-control`、daemon worker 在真正创建会话前也调用；version/status 路径不调用。`install/update` 传 `startsSession:false`，由 remote runtime 只报告 refusal。

- [ ] **Step 4: 观察 GREEN 与 CLI 回归**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperCli.test.ts tests/wp1ManagedParentCli.test.ts tests/backgroundSessions.test.ts tests/sshSession.test.ts tests/b3WorktreeSettings.test.ts`
Expected: 全部 PASS。

Run: `bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck`
Expected: exit 0。

- [ ] **Step 5: 提交**

```bash
git add src/mainPolicyHelper.ts src/utils/settings/policyHelperSources.ts src/utils/settings/managedSettingsRuntime.ts src/main.tsx src/entrypoints/cli.tsx tests/policyHelperCli.test.ts
git commit -m "Run policy helpers before CLI sessions" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 6: SDK owner、remote verified/approved 决策与 arm/retire

**Files:**
- Modify: `src/utils/sdkQuery.ts:778-938`
- Modify: `src/services/remoteManagedSettings/index.ts:415-605`
- Modify: `src/services/remoteManagedSettings/securityCheck.tsx:17-76`
- Modify: `src/components/ManagedSettingsSecurityDialog/utils.ts`
- Test: `tests/policyHelperSdk.test.ts`
- Test: `tests/policyHelperRemote.test.ts`
- Test: `tests/policyHelperRemoteFetch.test.ts`

**Interfaces:**
- Consumes: Task 4 runtime、Task 5 source adapter、现有 `withParentForCleanup()`、`finalizeQueryScope()`、remote security dialog。
- Produces: `RemotePolicyDecision`、`subscribeRemotePolicyDecisions()`、`handleRemotePolicyDecision()`；不改变 `Options` 公共字段。

- [ ] **Step 1: 写 SDK 隔离和 remote decision 失败测试**

```ts
import { beforeEach, describe, expect, test } from 'bun:test'
import { handleRemotePolicyDecision } from '../src/utils/settings/policyHelperRemote.ts'
import { getPolicyHelperSnapshot } from '../src/utils/settings/policyHelperState.ts'
import {
  disposePolicyHelper,
  retirePolicyHelper,
  runPolicyHelperPass,
} from '../src/utils/settings/policyHelperRuntime.ts'
import { getPlatform } from '../src/utils/platform.ts'
import { runWithParentSnapshot } from '../src/utils/sdkQueryScope.ts'

const os = getPlatform()
const remoteDocument = (path: string) => ({
  policyHelpers: { [os]: { path } },
})

describe('remote policy helper decisions', () => {
  beforeEach(() => retirePolicyHelper('test reset'))

  test('does not execute an unverified cached remote helper', async () => {
    let runs = 0
    await handleRemotePolicyDecision({
      settings: remoteDocument('/opt/helper'),
      verified: false,
      approved: false,
    }, { runner: async () => { runs++; return { attempts: 1, output: {} } }, schedule: false })
    expect(runs).toBe(0)
    expect(getPolicyHelperSnapshot()).toBeUndefined()
  })

  test('applies an approved remote helper', async () => {
    await handleRemotePolicyDecision({
      settings: remoteDocument('/opt/helper'),
      verified: true,
      approved: true,
    }, {
      runner: async () => ({ attempts: 1, output: { managedSettings: { cleanupPeriodDays: 7 } } }),
      schedule: false,
    })
    expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({ cleanupPeriodDays: 7 })
  })

  test('drops output when a newer decision revokes the entry during execution', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const first = handleRemotePolicyDecision({
      settings: remoteDocument('/opt/helper'),
      verified: true,
      approved: true,
    }, {
      runner: async () => {
        await gate
        return { attempts: 1, output: { managedSettings: { cleanupPeriodDays: 99 } } }
      },
      schedule: false,
    })
    await handleRemotePolicyDecision({ settings: {}, verified: true, approved: true })
    release()
    await first
    expect(getPolicyHelperSnapshot()).toBeUndefined()
  })
})

describe('SDK policy helper owner scope', () => {
  test('keeps different outputs in their own owners and preserves the survivor on cleanup', async () => {
    const a = {}, b = {}
    await runWithParentSnapshot(undefined, async () => {
      await runPolicyHelperPass({
        document: { source: 'file', settings: { policyHelper: { path: '/opt/a' } }, verified: true, approved: true },
        platform: os,
        runner: async () => ({ attempts: 1, output: { managedSettings: { permissions: { deny: ['A'] } } } }),
        schedule: false,
      }, a)
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({ permissions: { deny: ['A'] } })
    }, a)
    await runWithParentSnapshot(undefined, async () => {
      await runPolicyHelperPass({
        document: { source: 'file', settings: { policyHelper: { path: '/opt/b' } }, verified: true, approved: true },
        platform: os,
        runner: async () => ({ attempts: 1, output: { managedSettings: { permissions: { deny: ['B'] } } } }),
        schedule: false,
      }, b)
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({ permissions: { deny: ['B'] } })
    }, b)
    await runWithParentSnapshot(undefined, () => disposePolicyHelper(), a)
    await runWithParentSnapshot(undefined, async () => {
      expect(getPolicyHelperSnapshot()?.output.managedSettings).toEqual({ permissions: { deny: ['B'] } })
      await disposePolicyHelper()
    }, b)
  })
})
```

另创建 `tests/policyHelperRemoteFetch.test.ts`，走真实 `loadRemoteManagedSettings()` 与 axios HTTP 边界，不直接写 decision state：

```ts
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const dirs: string[] = []
afterEach(async () => {
  const { stopBackgroundPolling } = await import('../src/services/remoteManagedSettings/index.ts')
  stopBackgroundPolling()
  delete process.env.CLAUDE_CONFIG_DIR
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

mock.module('axios', () => ({
  default: {
    get: async () => ({
      status: 200,
      data: {
        uuid: 'offline-settings',
        checksum: 'offline-checksum',
        settings: { policyHelpers: { default: { cleanupPeriodDays: 90 } } },
      },
    }),
  },
}))
mock.module('../src/utils/auth.js', () => ({
  checkAndRefreshOAuthTokenIfNeeded: async () => {},
  getAnthropicApiKeyWithSource: () => ({ key: 'offline-placeholder' }),
  getClaudeAIOAuthTokens: () => null,
}))
mock.module('../src/utils/model/providers.js', () => ({
  getAPIProvider: () => 'firstParty',
  isFirstPartyAnthropicBaseUrl: () => true,
}))
mock.module('../src/bootstrap/state.js', () => ({ getIsInteractive: () => false }))

describe('remote managed settings decision publication', () => {
  test('publishes a verified approved decision only after a successful fetch and security check', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wp1c-remote-'))
    dirs.push(dir)
    process.env.CLAUDE_CONFIG_DIR = join(dir, '.claude')
    const {
      loadRemoteManagedSettings,
      subscribeRemotePolicyDecisions,
    } = await import('../src/services/remoteManagedSettings/index.ts')
    const decisions: Array<{ verified: boolean; approved: boolean }> = []
    const unsubscribe = subscribeRemotePolicyDecisions(decision => {
      decisions.push({ verified: decision.verified, approved: decision.approved })
    })
    try {
      await loadRemoteManagedSettings()
      expect(decisions.at(-1)).toEqual({ verified: true, approved: true })
    } finally {
      unsubscribe()
    }
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperSdk.test.ts tests/policyHelperRemote.test.ts tests/policyHelperRemoteFetch.test.ts`
Expected: exit 1，remote adapter/subscription 不存在；SDK 测试包含不同输出的真实隔离断言。

- [ ] **Step 3: 实现 remote decision 与 SDK 生命周期**

在 `policyHelperRemote.ts` 定义 decision type；service `index.ts` 仅 type-import，publisher/subscription 实现为：

```ts
const remotePolicyDecisionListeners = new Set<RemotePolicyDecisionListener>()

export function subscribeRemotePolicyDecisions(
  listener: RemotePolicyDecisionListener,
): () => void {
  remotePolicyDecisionListeners.add(listener)
  return () => { remotePolicyDecisionListeners.delete(listener) }
}

async function publishRemotePolicyDecision(
  decision: RemotePolicyDecision,
): Promise<void> {
  for (const listener of [...remotePolicyDecisionListeners]) {
    await listener(decision)
  }
}
```

决策对象类型为：

```ts
export type RemotePolicyDecision = {
  settings: SettingsJson | null
  verified: boolean
  approved: boolean
}
export type RemotePolicyDecisionListener = (
  decision: RemotePolicyDecision,
) => void | Promise<void>
export function subscribeRemotePolicyDecisions(listener: RemotePolicyDecisionListener): () => void
```

`securityCheck.tsx` 与 dialog utils 使用下面的结构提取 helper 执行权限和 payload 风险；path/script 永远属于危险 shell 设置，static payload 递归复用现有 hooks/env/shell 检查：

```ts
export type DangerousSettings = {
  shellSettings: Partial<Record<DangerousShellSetting | string, string>>
  envVars: Record<string, string>
  hasHooks: boolean
  hooks?: unknown
  policyPayloads: Record<string, unknown>
}

function collectPolicyHelpers(
  settings: SettingsJson,
  output: DangerousSettings,
): void {
  const raw = settings.policyHelpers
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  for (const [osKey, rawEntry] of Object.entries(raw)) {
    if (osKey === 'default') {
      collectStaticPayload(rawEntry, 'policyHelpers.default', output)
      continue
    }
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const entry = rawEntry as Record<string, unknown>
    if (typeof entry.path === 'string') output.shellSettings[`policyHelpers.${osKey}`] = entry.path
    if (typeof entry.script === 'string') output.shellSettings[`policyHelpers.${osKey}`] = entry.script
    collectStaticPayload(entry.defaultSettings, `policyHelpers.${osKey}.defaultSettings`, output)
  }
}

function collectStaticPayload(
  payload: unknown,
  field: string,
  output: DangerousSettings,
): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
  const sanitized = { ...(payload as SettingsJson) }
  delete sanitized.policyHelper
  delete sanitized.policyHelpers
  const nested = extractDangerousSettings(sanitized)
  Object.assign(output.shellSettings, nested.shellSettings)
  Object.assign(output.envVars, nested.envVars)
  output.hasHooks ||= nested.hasHooks
  if (nested.hasHooks) output.hooks = nested.hooks
  output.policyPayloads[field] = {
    shellSettings: nested.shellSettings,
    envVars: nested.envVars,
    hasHooks: nested.hasHooks,
    hooks: nested.hooks,
  }
}
```

`extractDangerousSettings()` 初始化 `policyPayloads:{}` 并调用 `collectPolicyHelpers()`；`hasDangerousSettingsChanged()` 的比较对象额外包含 `policyPayloads`，`formatDangerousSettingsList()` 继续只显示字段名，不显示 path/script 或 env 值。非交互保持上游自动批准语义；交互必须经 dialog 接受后 `approved:true`。

`fetchAndLoadRemoteManagedSettings()` 不再只返回 settings：保留当前返回类型给旧调用方，同时向 decision publisher 发送以下事件：

- 启动 cache 读取：`verified:false, approved:false`。
- fetch/304 成功且 security result 非 rejected：`verified:true, approved:true`。
- fetch 失败而使用 stale cache：`verified:false, approved:false`。
- 空 remote 设置：`settings:{}, verified:true, approved:true`。

事件在 `setSessionCache()` 后、`settingsChangeDetector.notifyChange()` 前发送。remote adapter 完整实现如下：

```ts
export type PolicyHelperRemoteOptions = {
  runner?: typeof runPolicyHelper
  schedule?: boolean
  startsSession?: boolean
  onRefusal?: (error: Error) => void
}

export async function handleRemotePolicyDecision(
  decision: RemotePolicyDecision,
  options: PolicyHelperRemoteOptions = {},
): Promise<void> {
  const settings = decision.settings ?? {}
  const document: PolicyHelperBaseDocument = {
    source: 'remote', settings, verified: decision.verified, approved: decision.approved,
  }
  const selection = selectPolicyHelper(document, getPlatform())
  try {
    if (selection?.kind === 'default') {
      const dangerous = extractDangerousSettings(selection.fallback.settings)
      if (!decision.approved && hasDangerousSettings(dangerous)) {
        retirePolicyHelper('remote static payload is not approved')
        return
      }
    }
    if (selection) {
      await runPolicyHelperPass({
        document, platform: getPlatform(), runner: options.runner,
        schedule: options.schedule, startsSession: options.startsSession,
      })
      return
    }
    retirePolicyHelper('remote helper configuration was removed')
    // An empty verified remote document can unshadow a local OS-admin helper.
    const local = await getStartupPolicyHelperDocument()
    if (local && local.source !== 'remote') {
      await runPolicyHelperPass({
        document: local, platform: getPlatform(), runner: options.runner,
        schedule: options.schedule, startsSession: options.startsSession,
      })
    }
  } catch (error) {
    if (options.onRefusal) {
      options.onRefusal(error instanceof Error ? error : new Error(String(error)))
      return
    }
    throw error
  }
}
```

remote helper 只有在 `verified && approved` 后执行，该 guard 由 Task 4 runtime 再次检查。无会话 install/update 只记录 refusal。SDK 的 `onRefusal` 必须 abort 该 query；CLI 无人观察会话使用现有退出路径，交互会话记录 `pendingRefusal` 并允许当前会话继续，下一次 `runPolicyHelperPass()` 在创建新 execution 前抛出该 pending refusal。

SDK `initialize()` 在 environment/config-home pin 后、`enableConfigs()` 前调用 Task 5 `runStartupPolicyHelperPass(true)`，并将 runner/subscription/timer 绑定到当前 `parentScope` owner。`runWithParentSnapshot(parent, callback, owner)` 用于 remote continuation，确保更新原 owner store。cleanup 在 `withParentForCleanup()` 中先 `disposePolicyHelper()`，再 `finalizeQueryScope()`；不得让 remote late callback 重建已清理 scope。

补真实隔离断言：owner A 发布 `deny:['A']`，owner B 发布 `deny:['B']`，两个 scope 各自读取自己的 policy；dispose A 后 B 不变，host 不受影响。

- [ ] **Step 4: 观察 GREEN 与 SDK/remote 回归**

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/policyHelperSdk.test.ts tests/policyHelperRemote.test.ts tests/policyHelperRemoteFetch.test.ts tests/wp1ManagedParentSdkLease.test.ts tests/sdkQueryLifecycle.test.ts tests/sdkQueryPluginScope.test.ts tests/sdkQueryCleanupSnapshot.test.ts tests/b4RemoteEnvironmentSources.test.ts`
Expected: 全部 PASS。

Run: `bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 typecheck`
Expected: exit 0。

- [ ] **Step 5: 提交**

```bash
git add src/utils/sdkQuery.ts src/services/remoteManagedSettings/index.ts src/services/remoteManagedSettings/securityCheck.tsx src/components/ManagedSettingsSecurityDialog/utils.ts src/utils/settings/policyHelperRemote.ts tests/policyHelperSdk.test.ts tests/policyHelperRemote.test.ts tests/policyHelperRemoteFetch.test.ts
git commit -m "Scope policy helpers to SDK and remote decisions" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

---

### Task 7: 真实 dist、coverage、whole-branch 终审、矩阵与 PR

**Files:**
- Create: `tests/integration/config-acceptance/wp1-policy-helpers.test.ts`
- Modify: `docs/architecture/coverage/upstream-policy-helpers.yaml`
- Modify: `docs/architecture/coverage/manifest.yaml`
- Modify: `docs/architecture/INDEX.md`
- Modify: `fixtures/upstream-config/env-consumers.json`
- Modify: `fixtures/upstream-config/2.1.311/compatibility.yaml`

**Interfaces:**
- Consumes: Tasks 1–6 的全部生产接口和 `createSdkHarness`、隔离 dist fixture。
- Produces: 四个单数条目 aligned；coverage 登记真实文件；最终 103/610；PR #17 更新但不合并。

- [ ] **Step 1: 写真实 dist 验收**

创建 `tests/integration/config-acceptance/wp1-policy-helpers.test.ts`，使用真实 `dist/sdk.mjs` 字节副本、隔离 HOME/`CLAUDE_CONFIG_DIR`、临时可执行 double 和本地 mock。至少包含：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, copyFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { distSdkPath } from '../support/dist-fixture.ts'
import { createSdkHarness, type DistSdk, type SdkHarness } from '../support/sdk.ts'
import { getPlatform } from '../../../src/utils/platform.ts'

let harness: SdkHarness | undefined
const TEST_TIMEOUT_MS = 25_000

async function createFreshDistHarness(): Promise<SdkHarness> {
  const current = await createSdkHarness()
  const sdkPath = await distSdkPath()
  const isolatedDist = join(current.sandbox.home, 'dist')
  await mkdir(isolatedDist)
  const isolatedSdk = join(isolatedDist, 'sdk.mjs')
  await copyFile(sdkPath, isolatedSdk)
  for await (const file of new Bun.Glob('fsevents-*.node').scan({ cwd: dirname(sdkPath), onlyFiles: true })) {
    await copyFile(join(dirname(sdkPath), file), join(isolatedDist, file))
  }
  current.sdk = await import(pathToFileURL(isolatedSdk).href) as DistSdk
  return current
}

afterEach(async () => {
  if (harness) await harness.cleanup()
  harness = undefined
})

async function loadOfflineManagedSettings(settings: Record<string, unknown>): Promise<void> {
  await writeFile(
    join(harness!.sandbox.home, '.claude', 'remote-settings.json'),
    JSON.stringify(settings),
  )
  const bootstrap = harness!.track(harness!.sdk.query({
    prompt: 'Initialize the offline managed cache without a model',
    options: {
      ...harness!.baseOptions,
      env: { ...harness!.baseOptions.env, ANTHROPIC_BASE_URL: undefined },
      model: 'wp1c-model', tools: [], persistSession: false,
    },
  }))
  try {
    const loaded = await bootstrap.getSettings()
    expect(loaded.sources.some(source => source.source === 'policySettings')).toBe(true)
  } finally {
    await bootstrap.close('Offline managed cache initialized')
  }
  expect(harness!.mock.requests.filter(request => request.path === '/v1/messages')).toHaveLength(0)
}

async function executableMarkerHelper(): Promise<{ path: string; marker: string }> {
  const marker = join(harness!.sandbox.home, 'helper-executed')
  const path = join(harness!.sandbox.home, 'policy-helper')
  await writeFile(path, `#!/bin/sh\nprintf executed > ${JSON.stringify(marker)}\nprintf '{}'\n`, { mode: 0o700 })
  await chmod(path, 0o700)
  return { path, marker }
}

describe('WP1-C dist policy helpers', () => {
  test('serves a safe static defaultSettings payload from the real offline remote cache', async () => {
    harness = await createFreshDistHarness()
    await loadOfflineManagedSettings({
      policyHelpers: { default: { cleanupPeriodDays: 90 } },
      permissions: { deny: ['Read'] },
      cleanupPeriodDays: 30,
    })
    const query = harness.track(harness.sdk.query({
      prompt: 'Read static policy without running a model',
      options: { ...harness.baseOptions, model: 'wp1c-model', tools: [], persistSession: false },
    }))
    const settings = await query.getSettings()
    const policy = settings.sources.find(source => source.source === 'policySettings')
    expect(policy?.settings.cleanupPeriodDays).toBe(90)
    expect(policy?.settings.permissions).toBeUndefined()
    expect(harness.mock.requests.filter(request => request.path === '/v1/messages')).toHaveLength(0)
  }, TEST_TIMEOUT_MS)

  test('does not execute an unverified cached remote helper', async () => {
    harness = await createFreshDistHarness()
    const helper = await executableMarkerHelper()
    await loadOfflineManagedSettings({
      policyHelpers: { [getPlatform()]: { path: helper.path } },
      cleanupPeriodDays: 30,
    })
    const query = harness.track(harness.sdk.query({
      prompt: 'Do not execute an unverified helper',
      options: { ...harness.baseOptions, model: 'wp1c-model', tools: [], persistSession: false },
    }))
    const settings = await query.getSettings()
    expect(settings.sources.find(source => source.source === 'policySettings')?.settings.cleanupPeriodDays).toBe(30)
    await expect(stat(helper.marker)).rejects.toMatchObject({ code: 'ENOENT' })
  }, TEST_TIMEOUT_MS)

  test('never executes helper configuration supplied as SDK parent settings', async () => {
    harness = await createFreshDistHarness()
    const helper = await executableMarkerHelper()
    const query = harness.track(harness.sdk.query({
      prompt: 'Ignore parent helper configuration',
      options: {
        ...harness.baseOptions,
        managedSettings: {
          policyHelper: { path: helper.path },
          permissions: { deny: ['Read'] },
        },
        model: 'wp1c-model', tools: [], persistSession: false,
      },
    }))
    const settings = await query.getSettings()
    expect(settings.sources.find(source => source.source === 'policySettings')?.settings.permissions).toEqual({ deny: ['Read'] })
    await expect(stat(helper.marker)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(harness.mock.requests.filter(request => request.path === '/v1/messages')).toHaveLength(0)
  }, TEST_TIMEOUT_MS)
})
```

verified remote helper 的正向执行、失败和 arm/retire 由 Task 6 的真实 service+本地 mock 测试覆盖；external dist 会拒绝自定义 remote base URL，不能伪称在这套 dist harness 中完成了 live fetch。以上三个 dist 用例都驱动真实 artifact 和可观察行为，没有 production test flag。

- [ ] **Step 2: 构建并运行 dist 验收**

Run: `bun run --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 build`
Expected: exit 0。

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 test tests/integration/config-acceptance/wp1-policy-helpers.test.ts --timeout 25000`
Expected: 全部实际断言 PASS。Tasks 1–6 已完成，首轮通过属于 acceptance verification；真实失败必须先保留 RED，再最小修复。

- [ ] **Step 3: 更新真实 coverage 并执行 whole-branch 终审**

把实际创建且通过的生产/测试文件加入 `upstream-policy-helpers.yaml`；在 `env-consumers.json` 增加 `policyHelper`、`policyHelper.path`、`policyHelper.timeoutMs`、`policyHelper.refreshIntervalMs` 的真实消费者。复数 `policyHelpers` 不新增矩阵 ID。

运行独立 whole-branch reviewer，审查：来源选择、path/script、安全环境、1 MiB、retry、replace/merge、parent 禁止、startup failure、refresh、remote approval/arm/retire、SDK cleanup 和 dist 测试有效性。Critical/Important 全部修复并复审至 0。

- [ ] **Step 4: 用户最终批准后更新矩阵**

只有 whole-branch 终审 0 Critical/Important 且用户明确批准 spec 后，才将四个条目改为：

```yaml
status: aligned
verifiedVersion: 2.1.311
currentReview:
  by: kimi
  at: 2026-12-12
  baseline: 2.1.311
spec: upstream-policy-helpers
exclusion: null
```

implementation/tests/evidence 使用真实文件与离线行为，不虚报 live MDM/remote/SSH/tmux。将 spec、coverage、manifest、INDEX 对应状态改 approved。

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 scripts/checkUpstreamConfigImplementationRoadmap.ts --write`
Expected: 620 entries、0 diagnostics，origin SHA 不变。

Run: `bun --cwd /Users/fengcaiwen/GolandProjects/claude-code/.claude/worktrees/upstream-config-b0 scripts/checkUpstreamConfigCompatibility.ts --mode final`
Expected: **103 aligned / 610 ignored / 8 blocked / 10 excluded**，0 diagnostics。

- [ ] **Step 5: 最终门禁与提交**

```bash
bun run typecheck
bun run test
bun run build
bun run test:integration --suite=config-acceptance --no-build
bun run test:integration --suite=sdk --no-build
bun scripts/check-design-docs.ts
bun scripts/checkUpstreamConfigCompatibility.ts --mode final
bun scripts/checkUpstreamConfigImplementationRoadmap.ts
```

Expected: 全部 exit 0，无 `Failed test files`，无新增无原因 skip。

```bash
git add src tests docs/architecture docs/superpowers fixtures/upstream-config/env-consumers.json fixtures/upstream-config/2.1.311/compatibility.yaml
git commit -m "Align WP1 policy helpers" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

`git add src` 前必须 `git status --short` 确认四个 token-count fixture 不被纳入；更安全的做法是逐文件 add 本工作包实际变更。

- [ ] **Step 6: 推送、PR 证据与 CI**

```bash
git push origin worktree-upstream-config-b0
```

保留 PR #17 原 body，追加 WP1-C 四个 aligned、复数实现范围、独立终审、用户批准、真实测试与 CI 链接；明确 live 企业系统未执行。等待该 head 的实际 `ci / verify`，只有 SUCCESS 才记录通过。PR 保持 OPEN，不合并。

## Self-Review

- Spec §1–§3 的四个条目和复数范围分别由 Tasks 1–7 覆盖；复数不新增矩阵 ID。
- Spec §4 的异步执行/同步快照由 Tasks 2、4 覆盖；CLI/SDK 启动与 owner 生命周期由 Tasks 5、6 覆盖。
- Spec §5 的 path、script、retry、payload、replace/merge、static fallback、remote generation 和诊断均有对应红测。
- Spec §6 的真实 dist、全量门禁、独立终审、用户批准和 PR 边界由 Task 7 覆盖。
- 所有跨任务类型名保持一致：`HelperConfig`、`HelperOutput`、`PolicyHelperBaseDocument`、`PolicyHelperSelection`、`PolicyHelperSnapshot`、`runPolicyHelperPass()`。
- 计划中出现的测试文件名若与仓库既有 suite 不一致，只允许换成真实等价回归文件；新增 WP1-C 文件名不得更改来逃避覆盖。
