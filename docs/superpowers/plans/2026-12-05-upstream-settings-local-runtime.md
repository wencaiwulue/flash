# WP1-A Settings、配置路径与持久化环境运行时 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 真实实现并对齐 `env`、`CLAUDE_CONFIG_DIR`、`CLAUDE_CODE_PROJECT_DIR_NAME`、`CLAUDE_ENV_FILE`，使 4 条 ignored 配置在真实消费者和失败测试后转 aligned。

**Architecture:** 在现有 envUtils/managedEnv/sessionEnvironment/sessionStorage/memdir/provider 中增加窄接口。CLI 在启动时固定 ConfigHome 和项目名；SDK 在 query 环境作用域内做同样的来源解析。`CLAUDE_CONFIG_DIR` 由独立预解析定向读取，普通 settings.env 永远不应用它。环境脚本按路径、mtimeMs、size 失效，PowerShell 只接收安全解析后的变量映射。

**Tech Stack:** Bun、TypeScript、Zod、React/Ink、YAML、Bun test、dist SDK integration、mock Anthropic、隔离临时目录。

## Global Constraints

- 主责 spec：`docs/superpowers/specs/2026-12-05-upstream-settings-local-runtime-design.md`。
- 复用 `worktree-upstream-config-b0`；不合并 PR #17 到 main，除非用户另行确认。
- 不读取真实 HOME/凭据，不提交 KEY/TOKEN/SECRET 值，不访问真实模型或外部账号。
- 不用 test.skip、放宽断言或只改矩阵状态冒充完成；原始 `implementation-roadmap.origin.json` 不变。
- 每项改动先观察真实消费者红测，再最小实现；每个任务独立提交并做独立 spec/code review。
- 提交以 `Co-Authored-By: Kimi <noreply@anthropic.com>` 结尾。
- 四个 token-count 未跟踪 fixture 不动；不提交 dist、node_modules 或本机上游二进制。
- 配置来源顺序固定为 user < project < local < flag < managed；普通 shell 变量可被 settings 覆盖，只有 Desktop/runner/宿主显式登记的 launch 键优先于 settings。
- 日志只能包含路径、键名、行号或元数据，不能包含环境变量值。

---

### Task 1: ConfigHome 启动预解析与项目目录名

**Files:**
- Modify: `src/utils/envUtils.ts`
- Create: `src/utils/configHomeSettings.ts`
- Create: `src/utils/projectDirectoryName.ts`
- Modify: `src/utils/sessionStorage.ts:432-439`
- Modify: `src/utils/sessionStoragePortable.ts:325-331`
- Modify: `src/memdir/paths.ts:203-235`
- Modify: `src/entrypoints/init.ts:62-80`
- Test: `tests/wp1ConfigPaths.test.ts`

**Interfaces:**
- Produces: `ClaudeConfigHomeSettings = { user?: string; managed?: string }`。
- Produces: `resolveClaudeConfigHome(settings?): { path: string; source: 'launch'|'managed'|'user'|'default' }`。
- Produces: `pinClaudeConfigHome(settings?): void`、`getClaudeConfigHomeRestartWarning(settings?): string | undefined`、`resetClaudeConfigHomeForTests(): void`。
- Produces: `getStartupConfigHomeSettings(): ClaudeConfigHomeSettings`，只读取 enabled user 与 policy，不读取 project/local。
- Produces: `getProjectDirectoryName(): string | undefined`、`pinProjectDirectoryName(): void`、`resetProjectDirectoryNameForTests(): void`。
- `getProjectDir()`、portable `getProjectDir()` 与 `getAutoMemPath()` 使用同一项目名；CLI 固定后运行中 env 变化不切换路径。

- [x] **Step 1: 写失败测试**

创建 `tests/wp1ConfigPaths.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import {
  getClaudeConfigHomeDir,
  getClaudeConfigHomeRestartWarning,
  pinClaudeConfigHome,
  resetClaudeConfigHomeForTests,
} from '../src/utils/envUtils.ts'
import {
  getProjectDirectoryName,
  pinProjectDirectoryName,
  resetProjectDirectoryNameForTests,
} from '../src/utils/projectDirectoryName.ts'
import {
  getProjectDir,
  resetProjectForTesting,
} from '../src/utils/sessionStorage.ts'
import { getProjectDir as getPortableProjectDir } from '../src/utils/sessionStoragePortable.ts'
import { getAutoMemPath } from '../src/memdir/paths.ts'

const original = {
  config: process.env.CLAUDE_CONFIG_DIR,
  project: process.env.CLAUDE_CODE_PROJECT_DIR_NAME,
}

afterEach(() => {
  for (const [key, value] of Object.entries({
    CLAUDE_CONFIG_DIR: original.config,
    CLAUDE_CODE_PROJECT_DIR_NAME: original.project,
  })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetProjectDirectoryNameForTests()
  resetClaudeConfigHomeForTests()
  resetProjectForTesting()
  getProjectDir.cache.clear()
  getAutoMemPath.cache.clear()
})

describe('ConfigHome', () => {
  test('pins an absolute NFC config home and ignores later environment writes', () => {
    const root = mkdtempSync(join(tmpdir(), 'wp1-config-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = join(root, 'é')
      pinClaudeConfigHome()
      expect(getClaudeConfigHomeDir()).toBe(join(root, 'é').normalize('NFC'))
      process.env.CLAUDE_CONFIG_DIR = join(root, 'other')
      expect(getClaudeConfigHomeDir()).toBe(join(root, 'é').normalize('NFC'))
      expect(getClaudeConfigHomeRestartWarning({})).toContain('restart flash')
      expect(() => pinClaudeConfigHome()).toThrow('restart flash')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.each(['', 'relative/path'])('rejects invalid launch path %j', value => {
    process.env.CLAUDE_CONFIG_DIR = value
    expect(() => pinClaudeConfigHome()).toThrow('non-empty absolute path')
  })

  test('uses launch > managed > user without falling through an invalid high source', () => {
    const root = mkdtempSync(join(tmpdir(), 'wp1-sources-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = join(root, 'launch')
      pinClaudeConfigHome({
        user: join(root, 'user'),
        managed: join(root, 'managed'),
      })
      expect(getClaudeConfigHomeDir()).toBe(join(root, 'launch'))

      resetClaudeConfigHomeForTests()
      delete process.env.CLAUDE_CONFIG_DIR
      pinClaudeConfigHome({
        user: join(root, 'user'),
        managed: join(root, 'managed'),
      })
      expect(getClaudeConfigHomeDir()).toBe(join(root, 'managed'))

      resetClaudeConfigHomeForTests()
      expect(() => pinClaudeConfigHome({
        user: join(root, 'user'),
        managed: 'relative/managed',
      })).toThrow('non-empty absolute path')
      expect(getClaudeConfigHomeDir()).not.toBe(join(root, 'user'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('project directory name', () => {
  test.each(['work', 'A_1-x', 'a'.repeat(64)])('accepts %s when config dir is explicit', value => {
    process.env.CLAUDE_CONFIG_DIR = '/tmp/wp1-explicit'
    process.env.CLAUDE_CODE_PROJECT_DIR_NAME = value
    expect(getProjectDirectoryName()).toBe(value)
  })

  test.each(['', '.', '..', 'a/b', 'a\\b', 'a b', 'con', 'COM1', 'lpt9', 'a'.repeat(65)])('rejects %s', value => {
    process.env.CLAUDE_CONFIG_DIR = '/tmp/wp1-explicit'
    process.env.CLAUDE_CODE_PROJECT_DIR_NAME = value
    expect(getProjectDirectoryName()).toBeUndefined()
  })

  test('requires an explicit config dir', () => {
    delete process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'work'
    expect(getProjectDirectoryName()).toBeUndefined()
  })

  test('pins one validated project key for transcript, portable storage, and memory', () => {
    const root = mkdtempSync(join(tmpdir(), 'wp1-project-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = root
      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'work'
      pinClaudeConfigHome()
      pinProjectDirectoryName()
      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'other'
      expect(getProjectDirectoryName()).toBe('work')
      expect(getProjectDir('/unrelated-current-directory')).toBe(
        join(root, 'projects', 'work'),
      )
      expect(getPortableProjectDir('/another-current-directory')).toBe(
        join(root, 'projects', 'work'),
      )
      expect(getAutoMemPath()).toBe(
        join(root, 'projects', 'work', 'memory') + sep,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
```

- [x] **Step 2: 观察 RED**

Run: `bun test tests/wp1ConfigPaths.test.ts`
Expected: FAIL；新模块/导出不存在，不能用导入拼写错误替代预期功能失败。

- [x] **Step 3: 实现来源解析、启动固定与项目名生命周期**

在 `envUtils.ts` 顶部引入 `isAbsolute`，并添加完整实现：

```ts
export type ClaudeConfigHomeSettings = {
  user?: string
  managed?: string
}

export type ClaudeConfigHomeResolution = {
  path: string
  source: 'launch' | 'managed' | 'user' | 'default'
}

let pinnedConfigHome: string | undefined
let pinnedConfigHomeSource: ClaudeConfigHomeResolution['source'] | undefined
let launchConfigHome: string | undefined

export function resolveClaudeConfigHome(
  settings: ClaudeConfigHomeSettings = {},
): ClaudeConfigHomeResolution {
  const launch = process.env.CLAUDE_CONFIG_DIR
  const source = launch !== undefined
    ? 'launch'
    : settings.managed !== undefined
      ? 'managed'
      : settings.user !== undefined
        ? 'user'
        : 'default'
  const candidate = source === 'launch'
    ? launch
    : source === 'managed'
      ? settings.managed
      : source === 'user'
        ? settings.user
        : join(homedir(), '.claude')
  if (!candidate?.trim() || !isAbsolute(candidate)) {
    throw new Error('CLAUDE_CONFIG_DIR must be a non-empty absolute path')
  }
  return { path: candidate.normalize('NFC'), source }
}

export function pinClaudeConfigHome(
  settings: ClaudeConfigHomeSettings = {},
): void {
  const resolved = resolveClaudeConfigHome(settings)
  if (pinnedConfigHome !== undefined) {
    if (pinnedConfigHome !== resolved.path) {
      throw new Error('CLAUDE_CONFIG_DIR changed after startup; restart flash')
    }
    return
  }
  pinnedConfigHome = resolved.path
  pinnedConfigHomeSource = resolved.source
  launchConfigHome = process.env.CLAUDE_CONFIG_DIR
  getClaudeConfigHomeDir.cache?.clear?.()
}

export function hasExplicitClaudeConfigHome(): boolean {
  return pinnedConfigHomeSource !== undefined
    ? pinnedConfigHomeSource !== 'default'
    : process.env.CLAUDE_CONFIG_DIR !== undefined
}

export function getClaudeConfigHomeRestartWarning(
  settings: ClaudeConfigHomeSettings = {},
): string | undefined {
  if (pinnedConfigHome === undefined) return undefined
  const resolved = resolveClaudeConfigHome(settings)
  const explicitChange =
    process.env.CLAUDE_CONFIG_DIR !== launchConfigHome ||
    settings.managed !== undefined ||
    settings.user !== undefined
  if (explicitChange && resolved.path !== pinnedConfigHome) {
    return 'CLAUDE_CONFIG_DIR changed after startup; restart flash to use the new location'
  }
  return undefined
}

export function resetClaudeConfigHomeForTests(): void {
  pinnedConfigHome = undefined
  pinnedConfigHomeSource = undefined
  launchConfigHome = undefined
  getClaudeConfigHomeDir.cache?.clear?.()
}
```

把现有 getter 改为：

```ts
export const getClaudeConfigHomeDir = memoize(
  (): string => {
    if (pinnedConfigHome !== undefined) return pinnedConfigHome
    return (
      process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
    ).normalize('NFC')
  },
  () => pinnedConfigHome ?? process.env.CLAUDE_CONFIG_DIR ?? '<default>',
)
```

创建 `src/utils/configHomeSettings.ts`：

```ts
import type { ClaudeConfigHomeSettings } from './envUtils.js'
import { isSettingSourceEnabled } from './settings/constants.js'
import { getSettingsForSource } from './settings/settings.js'

export function getStartupConfigHomeSettings(): ClaudeConfigHomeSettings {
  return {
    user: isSettingSourceEnabled('userSettings')
      ? getSettingsForSource('userSettings')?.env?.CLAUDE_CONFIG_DIR
      : undefined,
    managed: getSettingsForSource('policySettings')?.env?.CLAUDE_CONFIG_DIR,
  }
}
```

创建 `src/utils/projectDirectoryName.ts`：

```ts
import { hasExplicitClaudeConfigHome } from './envUtils.js'

const PROJECT_NAME = /^[A-Za-z0-9_-]{1,64}$/
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i
let pinned = false
let pinnedName: string | undefined

function readProjectDirectoryName(): string | undefined {
  if (!hasExplicitClaudeConfigHome()) return undefined
  const value = process.env.CLAUDE_CODE_PROJECT_DIR_NAME
  if (!value || !PROJECT_NAME.test(value) || WINDOWS_RESERVED.test(value)) {
    return undefined
  }
  return value
}

export function getProjectDirectoryName(): string | undefined {
  return pinned ? pinnedName : readProjectDirectoryName()
}

export function pinProjectDirectoryName(): void {
  pinnedName = readProjectDirectoryName()
  pinned = true
}

export function resetProjectDirectoryNameForTests(): void {
  pinned = false
  pinnedName = undefined
}
```

`sessionStorage.ts` 导入 helper，并把 `getProjectDir` 改为：

```ts
export const getProjectDir = memoize(
  (projectDir: string): string => {
    const explicit = getProjectDirectoryName()
    return join(getProjectsDir(), explicit ?? sanitizePath(projectDir))
  },
  projectDir => [
    getClaudeConfigHomeDir(),
    projectDir,
    getProjectDirectoryName() ?? '',
  ].join('\0'),
)
```

`sessionStoragePortable.ts` 同样导入 helper，并改为：

```ts
export function getProjectDir(projectDir: string): string {
  return join(
    getProjectsDir(),
    getProjectDirectoryName() ?? sanitizePath(projectDir),
  )
}
```

`memdir/paths.ts` 导入 helper，默认分支改为：

```ts
const explicit = getProjectDirectoryName()
const projectKey = explicit ?? sanitizePath(getAutoMemBase())
return (
  join(projectsDir, projectKey, AUTO_MEM_DIRNAME) + sep
).normalize('NFC')
```

其 memoize resolver 改为：

```ts
() => [
  getProjectRoot(),
  getMemoryBaseDir(),
  getProjectDirectoryName() ?? '',
].join('\0'),
```

`init.ts` 在 `enableConfigs()` 成功后、`applySafeConfigEnvironmentVariables()` 前执行：

```ts
pinClaudeConfigHome(getStartupConfigHomeSettings())
pinProjectDirectoryName()
// The pre-pass may have read the default user file to discover the redirect.
// Reload all remaining settings from the fixed target directory.
resetSettingsCache()
applySafeConfigEnvironmentVariables()
```

加入对应 imports：`getStartupConfigHomeSettings`、`pinClaudeConfigHome`、`pinProjectDirectoryName`、`resetSettingsCache`。现有 CA-cert 调用保持在 settings env 应用之后。

- [x] **Step 4: 观察 GREEN 与现有路径回归**

Run: `bun test tests/wp1ConfigPaths.test.ts tests/agentMemorySnapshot.test.ts tests/sdkSessions.test.ts tests/sdkRewind.test.ts`
Expected: 全部 PASS、0 fail。

Run: `bun run typecheck`
Expected: exit 0。

- [x] **Step 5: 提交**

```bash
git add src/utils/envUtils.ts src/utils/configHomeSettings.ts src/utils/projectDirectoryName.ts src/utils/sessionStorage.ts src/utils/sessionStoragePortable.ts src/memdir/paths.ts src/entrypoints/init.ts tests/wp1ConfigPaths.test.ts
git commit -m "Pin config home and validate project directory names" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 2: settings.env 来源、修改与删除恢复

**Files:**
- Modify: `src/utils/managedEnv.ts`
- Modify: `src/utils/managedEnvConstants.ts`
- Test: `tests/wp1SettingsEnv.test.ts`

**Interfaces:**
- Consumes: `getStartupConfigHomeSettings()`、`getClaudeConfigHomeRestartWarning()`。
- Produces: `applyEffectiveSettingsEnvironment(values: Record<string, string>): void`。
- Produces: `protectLaunchEnvironmentKeys(keys: Iterable<string>): void`，供 Desktop/runner/宿主启动保护使用。
- Produces: `releaseSettingsEnvironment(): void`，供 SDK query 清理恢复本运行时所拥有的键；CLI 不调用。
- Produces: `SETTINGS_NEVER_READ_ENV_VARS`、`isSettingsEnvVarIgnored(key, value, source)`。
- 保留 SSH/Desktop/host-managed 过滤；普通 shell 原值用于删除恢复，不被当作全局 launch 保护。

- [x] **Step 1: 写真实消费者失败测试**

创建 `tests/wp1SettingsEnv.test.ts`。模块 mock 只替代设置来源和外部代理/证书副作用；被测环境合并、过滤与恢复均运行真实生产代码：

```ts
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

type Source =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings'
  | 'flagSettings'
  | 'policySettings'

type SourceSettings = { env?: Record<string, string> }
let sources: Partial<Record<Source, SourceSettings>>
let enabled: Set<Source>
let globalEnv: Record<string, string>

mock.module('../src/utils/settings/settings.ts', () => ({
  getSettingsForSource: (source: Source) => sources[source] ?? null,
  // Needed only while observing RED against the pre-refactor implementation.
  getSettings_DEPRECATED: () => ({
    env: Object.assign(
      {},
      ...([
        'userSettings', 'projectSettings', 'localSettings',
        'flagSettings', 'policySettings',
      ] as const)
        .filter(source => enabled.has(source))
        .map(source => sources[source]?.env ?? {}),
    ),
  }),
}))
mock.module('../src/utils/settings/constants.ts', () => ({
  isSettingSourceEnabled: (source: Source) => enabled.has(source),
}))
mock.module('../src/utils/config.ts', () => ({
  getGlobalConfig: () => ({ env: globalEnv }),
}))
mock.module('../src/services/remoteManagedSettings/syncCache.ts', () => ({
  isRemoteManagedSettingsEligible: () => false,
}))
mock.module('../src/utils/caCerts.ts', () => ({ clearCACertsCache: () => {} }))
mock.module('../src/utils/mtls.ts', () => ({ clearMTLSCache: () => {} }))
mock.module('../src/utils/proxy.ts', () => ({
  clearProxyCache: () => {},
  configureGlobalAgents: () => {},
}))

const {
  applyConfigEnvironmentVariables,
  applyEffectiveSettingsEnvironment,
  applySafeConfigEnvironmentVariables,
  releaseSettingsEnvironment,
  resetSettingsEnvironmentForTests,
} = await import('../src/utils/managedEnv.ts')

const keys = [
  'WP1_EXISTING', 'WP1_DELETE', 'WP1_NEW', 'WP1_UNTOUCHED',
  'WP1_SOURCE', 'WP1_PROJECT', 'WP1_UNTRUSTED', 'WP1_EMPTY',
  'WP1_NONSTRING', 'BAD-NAME', 'OTEL_LOGS_EXPORTER',
  'OTEL_METRICS_EXPORTER', 'OTEL_TRACES_EXPORTER',
  'OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_TOOL_CONTENT',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_PROJECT_DIR_NAME',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'CLAUDE_CODE_ENVIRONMENT_KIND',
  'ANTHROPIC_UNIX_SOCKET', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_REMOTE',
  'CLAUDE_CODE_IS_COWORK', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_TRANSCRIPT_LOCAL_GC',
] as const
const original = new Map(keys.map(key => [key, process.env[key]]))

beforeEach(() => {
  resetSettingsEnvironmentForTests()
  for (const key of keys) delete process.env[key]
  sources = {}
  enabled = new Set([
    'userSettings', 'projectSettings', 'localSettings',
    'flagSettings', 'policySettings',
  ])
  globalEnv = {}
})

afterEach(() => {
  resetSettingsEnvironmentForTests()
  for (const key of keys) {
    const value = original.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('settings-owned environment lifecycle', () => {
  test('applies new and changed values', () => {
    process.env.WP1_EXISTING = 'shell-old'
    applyEffectiveSettingsEnvironment({
      WP1_EXISTING: 'settings-new',
      WP1_NEW: 'created',
    })
    expect(process.env.WP1_EXISTING).toBe('settings-new')
    expect(process.env.WP1_NEW).toBe('created')
  })

  test('restores shell original and deletes newly introduced keys on removal', () => {
    process.env.WP1_EXISTING = 'shell-old'
    applyEffectiveSettingsEnvironment({
      WP1_EXISTING: 'settings-new',
      WP1_NEW: 'created',
    })
    applyEffectiveSettingsEnvironment({})
    expect(process.env.WP1_EXISTING).toBe('shell-old')
    expect(process.env.WP1_NEW).toBeUndefined()
  })

  test('does not restore over a later external write', () => {
    applyEffectiveSettingsEnvironment({ WP1_UNTOUCHED: 'from-settings' })
    process.env.WP1_UNTOUCHED = 'external-after'
    applyEffectiveSettingsEnvironment({})
    expect(process.env.WP1_UNTOUCHED).toBe('external-after')
  })

  test('keeps explicitly launch-protected keys unchanged', () => {
    process.env.WP1_EXISTING = 'launch-value'
    protectLaunchEnvironmentKeys(['WP1_EXISTING'])
    applyEffectiveSettingsEnvironment({ WP1_EXISTING: 'settings-value' })
    expect(process.env.WP1_EXISTING).toBe('launch-value')
  })

  test('releases settings-only keys before an SDK query scope exits', () => {
    applyEffectiveSettingsEnvironment({ WP1_NEW: 'created' })
    releaseSettingsEnvironment()
    expect(process.env.WP1_NEW).toBeUndefined()
  })

  test('tracks deletion through the real settings consumer', () => {
    process.env.WP1_EXISTING = 'shell-old'
    sources.userSettings = { env: { WP1_EXISTING: 'settings-new' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.WP1_EXISTING).toBe('settings-new')
    sources.userSettings = { env: {} }
    applyConfigEnvironmentVariables()
    expect(process.env.WP1_EXISTING).toBe('shell-old')
  })
})

describe('settings source rules', () => {
  test('applies trusted precedence and only pre-trust OTEL off exceptions', () => {
    sources.userSettings = { env: {
      WP1_SOURCE: 'user',
      WP1_PROJECT: 'user',
      WP1_UNTRUSTED: 'user',
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_LOG_USER_PROMPTS: '1',
      OTEL_METRICS_EXPORTER: 'user',
    } }
    sources.projectSettings = { env: {
      WP1_PROJECT: 'project',
      WP1_UNTRUSTED: 'project',
      OTEL_LOGS_EXPORTER: 'none',
      OTEL_LOG_USER_PROMPTS: '0',
      OTEL_LOG_TOOL_CONTENT: '1',
      OTEL_METRICS_EXPORTER: 'none',
    } }
    sources.flagSettings = { env: { OTEL_METRICS_EXPORTER: 'otlp' } }
    sources.policySettings = { env: { WP1_SOURCE: 'managed' } }

    applySafeConfigEnvironmentVariables()
    expect(process.env.WP1_SOURCE).toBe('managed')
    expect(process.env.WP1_PROJECT).toBe('user')
    expect(process.env.WP1_UNTRUSTED).toBe('user')
    expect(process.env.OTEL_LOGS_EXPORTER).toBe('none')
    expect(process.env.OTEL_LOG_USER_PROMPTS).toBe('0')
    expect(process.env.OTEL_LOG_TOOL_CONTENT).toBeUndefined()
    expect(process.env.OTEL_METRICS_EXPORTER).toBe('otlp')

    applyConfigEnvironmentVariables()
    expect(process.env.WP1_PROJECT).toBe('project')
    expect(process.env.WP1_UNTRUSTED).toBe('project')
    expect(process.env.OTEL_LOG_TOOL_CONTENT).toBe('1')
  })

  test('does not let a project OTEL off exception override the launch environment', () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp'
    sources.projectSettings = { env: { OTEL_LOGS_EXPORTER: 'none' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.OTEL_LOGS_EXPORTER).toBe('otlp')
  })

  test('honors canonical project < local < flag < managed order after trust', () => {
    sources.userSettings = { env: { WP1_SOURCE: 'user' } }
    sources.projectSettings = { env: { WP1_SOURCE: 'project' } }
    sources.localSettings = { env: { WP1_SOURCE: 'local' } }
    sources.flagSettings = { env: { WP1_SOURCE: 'flag' } }
    applyConfigEnvironmentVariables()
    expect(process.env.WP1_SOURCE).toBe('flag')
    sources.policySettings = { env: { WP1_SOURCE: 'managed' } }
    applyConfigEnvironmentVariables()
    expect(process.env.WP1_SOURCE).toBe('managed')
  })

  test('does not read a disabled user source', () => {
    enabled.delete('userSettings')
    sources.userSettings = { env: { WP1_SOURCE: 'user' } }
    applyConfigEnvironmentVariables()
    expect(process.env.WP1_SOURCE).toBeUndefined()
  })

  test('captures Desktop spawn keys as launch-protected', () => {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
    process.env.WP1_EXISTING = 'desktop'
    sources.userSettings = { env: { WP1_EXISTING: 'settings' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.WP1_EXISTING).toBe('desktop')
  })

  test('captures self-hosted runner spawn keys as launch-protected', () => {
    process.env.CLAUDE_CODE_ENVIRONMENT_KIND = 'byoc'
    process.env.WP1_EXISTING = 'runner'
    sources.userSettings = { env: { WP1_EXISTING: 'settings' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.WP1_EXISTING).toBe('runner')
  })

  test('filters ignored or invalid entries while preserving user routing and empty strings', () => {
    sources.userSettings = { env: {
      CLAUDE_CONFIG_DIR: '/tmp/must-not-move',
      CLAUDE_CODE_PROJECT_DIR_NAME: 'must-not-apply',
      CLAUDE_CODE_REMOTE: '1',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/must-not-apply',
      CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: '0',
      ANTHROPIC_BASE_URL: 'http://localhost.invalid',
      WP1_EMPTY: '',
      'BAD-NAME': 'bad',
      WP1_NONSTRING: 42 as unknown as string,
    } }
    sources.policySettings = { env: { CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: '1' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.CLAUDE_CONFIG_DIR).toBeUndefined()
    expect(process.env.CLAUDE_CODE_PROJECT_DIR_NAME).toBeUndefined()
    expect(process.env.CLAUDE_CODE_REMOTE).toBeUndefined()
    expect(process.env.CLAUDE_CODE_MESSAGING_SOCKET).toBeUndefined()
    expect(process.env.CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBe('1')
    expect(process.env.ANTHROPIC_BASE_URL).toBe('http://localhost.invalid')
    expect(process.env.WP1_EMPTY).toBe('')
    expect(process.env['BAD-NAME']).toBeUndefined()
    expect(process.env.WP1_NONSTRING).toBeUndefined()

    sources.policySettings = { env: { CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: '0' } }
    applySafeConfigEnvironmentVariables()
    expect(process.env.CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBeUndefined()
  })
})
```

- [x] **Step 2: 观察 RED**

Run: `bun test tests/wp1SettingsEnv.test.ts`
Expected: FAIL；新 helper/重置接口不存在，且当前实现仍使用 SAFE_ENV_VARS 且没有删除恢复。

- [x] **Step 3: 写入精确的全文件与 launch-only 忽略规则**

已复核精确二进制 SHA-256 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`。通用消费者是 `ebn() = U.has(...) || K(...)`；`Vl` 属于未验证 managed 投影，本任务不得使用它。下面展开 `U/K` 的 `Oit/zfe/Ue/me/ve/Pe/XUe`，并保留值与来源条件；`CLAUDE_CONFIG_DIR` 是本实现启动固定所需的额外普通应用禁区，仍由 Task 1 的独立预解析读取：

```ts
export const SETTINGS_NEVER_READ_ENV_VARS = new Set([
  // U + Oit + zfe
  'ANTHROPIC_UNIX_SOCKET', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'CLAUDE_CODE_HOST_AUTH_ENV_VAR', 'CLAUDE_CODE_HOST_GATEWAY_LINEAGE',
  'CLAUDE_CODE_HOST_CREDS_FILE', 'CLAUDE_BG_AUTH_SNAPSHOT_PATH',
  'CLAUDE_BG_SOCKET_TOKENS_PATH',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
  'CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR',
  'CCR_AGENT_PROXY_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION',
  'CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT',
  'CLAUDE_CODE_DISABLE_SUBSTITUTION_RM_PROMPT',
  'CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT',
  'CLAUDE_CODE_STRICT_INLINE_SHELL_RM_PROMPT',
  'CLAUDE_CODE_DISABLE_MOUNTED_DRIVE_RM_PROMPT',
  'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS',
  'CLAUDE_CODE_DISABLE_POWERSHELL_CMD_RM_DENY',
  'CLAUDE_CODE_DISABLE_ULTRAREVIEW_TRUST_CHECK',
  'CLAUDE_CODE_SANDBOX_LEAVE_PARENT_FOLDERS_ALONE',
  'CLAUDE_CODE_TRANSCRIPT_LOCAL_GC', 'CLAUDE_CODE_MANAGED_SETTINGS_PATH',
  'CLAUDE_CODE_EVAL_CONFINED', 'CLAUDE_CODE_SANDBOX_LEAVE_DENIES_TO_SRT_WIN',
  'CLAUDE_CODE_TUI_TRIAL', 'CLAUDE_RELAUNCH_SESSION_ADD_DIRS',
  'CLAUDE_BG_SESSION_PERMISSION_RULES', 'CLAUDE_BG_GATEWAY_WITHHELD',
  'CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'CLAUDE_CODE_SESSIONS_OAUTH_TOKEN',
  'CLAUDE_SESSION_INGRESS_TOKEN_FILE', 'CLAUDE_CODE_SESSION_KIND',
  'CLAUDE_CODE_SANDBOXED', 'CLAUDE_BG_WORKSPACE_TRUSTED',
  'CLAUDE_BG_CARRIED_PROMPTS_SHA256', 'CLAUDE_CODE_RELAUNCH_HOME_TRUST',
  'CLAUDE_BRIDGE_REATTACH_SESSION', 'CLAUDE_CODE_IGNORE_PERSISTED_TRUST',
  'CLAUDE_CODE_PROJECT_DIR_NAME', 'CLAUDE_PTY_HOST_EXEC',
  'CLAUDE_BG_PTY_AUTH', 'CLAUDE_BG_RV_AUTH', 'CLAUDE_BG_CLAIM_AUTH',
  'CLAUDE_BG_RENDEZVOUS_SOCK', 'CLAUDE_BG_BACKEND',
  'CLAUDE_BG_TCC_DISCLAIMED', 'CLAUDE_PTY_HOST_NO_STABLE_PATH',
  'CLAUDE_CODE_DISABLE_LAUNCHER_SIGN_IN',

  // Ue: launch/host-owned values
  'CLAUDE_CODE_REMOTE', 'CLAUDE_CODE_ATTRIBUTION_PROJECT',
  'CLAUDE_CODE_REMOTE_HERMETIC_MODE', 'CLAUDE_CODE_HOSTED_DESKTOP',
  'CLAUDE_CODE_ENVIRONMENT_KIND', 'CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE',
  'CLAUDE_RUNNER_ACTIVITY_FD', 'CLAUDE_RUNNER_UPDATE_BIN',
  'CLAUDE_CODE_WARN_DISK_FREE_GIB', 'CLAUDE_CODE_WARN_MEMORY_FREE_GIB',
  'CCR_BYOC_RESOURCE_WATCHDOG_TELEMETRY',
  'CLAUDE_CODE_BRIDGE_CHILD_AUTO_DEFAULT', 'CLAUDE_CODE_BRIDGE_CHILD_ARTIFACT',
  'CLAUDE_CODE_BRIDGE_CHILD_MACHINE_SETTINGS',
  'CLAUDE_CODE_BRIDGE_CHILD_PROJECTS_ENTRYPOINT',
  'CLAUDE_CODE_BRIDGE_MCP_CARRIER', 'CLAUDE_CODE_BRIDGE_PROMPT_SHA256',
  'CLAUDE_CODE_APPEND_PROMPT_HEAD', 'CLAUDE_CODE_BRIDGE_OWNER_ACCOUNT_UUID',
  'CLAUDE_CODE_BRIDGE_OWNER_ORG_UUID', 'CLAUDE_CODE_BRIDGE_SOURCE_DIR',
  'VOICE_STREAM_BASE_URL', 'CLAUDE_CODE_POLL_EVENTS',
  'CLAUDE_CODE_POLL_EVENT_DECLARATIONS', 'CLAUDE_CODE_ACCOUNT_UUID',
  'CLAUDE_CODE_ORGANIZATION_UUID', 'CLAUDE_CODE_USER_EMAIL',
  'CLAUDE_CODE_CONTAINER_ID', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SYNC_SESSION_REFS', 'CLAUDE_CODE_SKILL_PROPOSALS',
  'CLAUDE_CODE_REMOTE_SESSION_ID', 'CLAUDE_CODE_REMOTE_MCP_CONFIG',
  'CLAUDE_CODE_HOVER_REST', 'CCR_AGENT_PROXY_ENABLED',
  'CCR_AGENT_PROXY_RELAY_MODE', 'CCR_AGENT_PROXY_INCLUDE_HOSTS',
  'CCR_AGENT_PROXY_RECEIVE_GATE_DISABLED', 'CCR_AGENT_PROXY_UPLOAD_GATE_DISABLED',
  'CCR_AGENT_PROXY_JAVA_STORE_DIRECT_DISABLED',
  'CCR_AGENT_PROXY_NO_PROXY_LOCAL_ONLY', 'CCR_AGENT_PROXY_CA_WATCH_ENABLED',
  'CCR_AGENT_PROXY_NSS_RECORDS_DISABLED', 'CCR_AGENT_PROXY_CA_CERT_B64',
  'CCR_AGENT_PROXY_FRAME_HOSTS', 'SELF_HOSTED_RUNNER_AGENT_PROXY_URL',
  'CCR_AGENT_PROXY_STANDALONE_URL', 'AGENT_PROXY_URL', 'AGENT_PROXY_AUTH_TOKEN',
  'CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN', 'CLAUDE_CODE_MCP_SERVE_SETTINGS',
  'CLAUDE_CODE_MCP_SERVE_WORKSPACE_ROOT', 'CLAUDE_CODE_MCP_SERVE_TOOL_OUTPUT',
  'CLAUDE_CODE_MCP_SERVE_INTERFACE_MIN_VERSION',
  'CLAUDE_CODE_MCP_SERVE_ENABLED_PLUGINS',
  'CLAUDE_CODE_AGENT_PROXY_GIT_CONFIG', 'CLAUDE_CODE_AGENT_PROXY_GH_SHIM',
  'CLAUDE_CODE_AGENT_PROXY_GIT_HOSTS', 'SESSION_INGRESS_URL',
  'CLAUDE_CODE_REMOTE_SDK_URL', 'CCR_SESSION_PROFILE',
  'CLAUDE_CODE_REMOTE_SESSION_ORIGIN', 'CLAUDE_CODE_DISABLE_WORKING_SYNC_WATCH',
  'CLAUDE_CODE_WORKER_EPOCH', 'CLAUDE_CODE_DISABLE_WORKING_SYNC',
  'CLAUDE_CODE_CCR_EARLY_HYDRATE_PREFETCH', 'CLAUDE_CODE_CCR_EARLY_REMOTE_CONNECT',
  'CLAUDE_CODE_CCR_WORKER_SOCKET', 'CLAUDE_CODE_CCR_OWN_CONNECTION_POOL',
  'CLAUDE_CODE_CCR_EARLY_PLUGINS_SYNC', 'CLAUDE_CODE_CCR_EARLY_SKILLS_SYNC',
  'CLAUDE_CODE_CCR_EARLY_SYNC_AFTER_SETTINGS_REFUSAL',
  'CLAUDE_CODE_SYNC_REUSE_WITHIN_MS',
  'CLAUDE_CODE_SYNC_PLUGINS_DOWNLOAD_CONCURRENCY',
  'CLAUDE_CODE_MCP_HANDED_LISTINGS', 'CLAUDE_CODE_CCR_FOLD_FIRST_TURN_RESCAN',
  'CLAUDE_CODE_MCP_REGISTRY_FETCH_AT_STARTUP',
  'CLAUDE_CODE_MCP_ALWAYS_LOAD_JOIN_BEFORE_INPUT',
  'CLAUDE_CODE_CHROME_LATE_MCP_SERVER', 'CLAUDE_CODE_GROWTHBOOK_KICK_FROM_INIT',
  'CLAUDE_CODE_GROWTHBOOK_KICK_ON_WARM_CACHE',
  'CLAUDE_CODE_SKIP_MCP_DEBUG_LOG_FILES', 'CLAUDE_CODE_SLEEP_COMPACT',
  'CLAUDE_CODE_SLEEP_COMPACT_AFTER_MS', 'CLAUDE_CODE_CCR_SKIP_FRESH_MIGRATIONS',
  'CLAUDE_CODE_ATTACHMENTS_IN_USER_DATA', 'CLAUDE_CODE_MANAGED_CONFIG_PREFETCH',
  'CLAUDE_CODE_CONFIG_WATCH_EVENTS', 'CLAUDE_CODE_FLAG_FETCH_WAIT_MS',
  'CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF',
  'CLAUDE_CODE_HOME_SEED_HOLD_TIMEOUT_MS',
  'CLAUDE_CODE_HOME_SEED_VERDICT_TIMEOUT_MS',
  'CLAUDE_CODE_TRANSCRIPT_SLIM_TOOL_RESULTS',
  'CLAUDE_CODE_RESUME_SESSIONSTART_HOOKS_WAIT_MS',
  'CLAUDE_CODE_JIT_POLICY_AFTER_STARTUP', 'CLAUDE_CODE_PLAIN_DELTA_FAST_PATH',
  'CLAUDE_CODE_UNWATCHED_REPLY_HOLD_MS', 'CLAUDE_CODE_DISABLE_HOOK_FORWARDING',
  'CLAUDE_CODE_DISABLE_PLUGIN_FORWARDING', 'CLAUDE_CODE_DISABLE_TURN_HANDOFF',
  'CLAUDE_CODE_LAZY_ENV_GETTERS', 'CLAUDE_CODE_RESTRICTED',
  'CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG', 'CLAUDE_CODE_PERSONAL_CONFIG_FIX',

  // me + ve + Pe
  'CLAUDE_REMOTE_WORKFLOW_SCRIPT', 'CLAUDE_REMOTE_WORKFLOW_ARGS',
  'CLAUDE_WORKFLOW_NAME_ONLY', 'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_ENTRYPOINT_ON_REQUESTS', 'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_HOST_WORKTREE', 'CLAUDE_CODE_HOST_WORKTREE_FENCE',
  'CLAUDE_CODE_AUTOUPDATER_DISABLED_BY_HOST', 'CLAUDE_CODE_IS_COWORK',
  'CLAUDE_CODE_COWORK_FRAME_ARTIFACTS', 'CLAUDE_CODE_HOST_SCHEDULED_RUN',
  'CLAUDE_CODE_ARTIFACT_SHARE', 'CLAUDE_CODE_ARTIFACT_VERSIONS',
  'CLAUDE_CODE_CCR_SURFACE', 'CLAUDE_CODE_SESSION_ORIGIN',
  'CLAUDE_CODE_WITTY_DEWDROP', 'CLAUDE_CODE_CCR_EVENT_FLUSH_POLICY',
  'SYSTEM_REMINDER_MEMORY_CONTEXT', 'CLAUDE_CODE_MEMORY_SUBAGENT_APPEND',
  'CLAUDE_CODE_POST_TURN_MEMORY', 'CLAUDE_CODE_POST_TURN_MEMORY_CONFIG',
  'CLAUDE_CODE_POST_TURN_MEMORY_SYNC', 'CLAUDE_CODE_COORDINATOR_EXTRA_TOOLS',
  'CLAUDE_CODE_QUESTION_EXTENDED', 'CLAUDE_CODE_QUESTION_OPTIONAL_DESCRIPTIONS',
  'CLAUDE_CODE_AGENT_PROGRESS_SUMMARIES', 'CLAUDE_CODE_ATTACHMENTS_BY_PATH',
  'CLAUDE_CODE_MCP_APPS_HOST', 'CLAUDE_CODE_HOST_PROMPT_SUPERSEDES_RECORD',
  'CLAUDE_CODE_REMOTE_TOOLS_PIN_STORED_LOGIN',
  'CLAUDE_CODE_REMOTE_TOOLS_HOST_ALLOWS_UNATTENDED',
  'CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH', 'CLAUDE_CODE_SDK_HAS_SESSIONS_OAUTH_REFRESH',
  'CLAUDE_CODE_SDK_READS_SESSION_STATE', 'CLAUDE_CODE_SDK_READS_STARTUP_MARKS',
  'CLAUDE_CODE_EMIT_USER_PROMPT_SUBMIT_HOOK_EVENTS',
  'CLAUDE_CHROME_PAIRED_DEVICE_ID', 'CLAUDE_CHROME_TAB_GROUP_KEY',
  'CLAUDE_CODE_HOST_SKILL_CATALOG', 'CLAUDE_CODE_DESKTOP_SKILLS_PLUGIN_DIR',
  'CLAUDE_CODE_DESKTOP_CONNECTOR_NAMES',
  'CLAUDE_CODE_ATTRIBUTION_STATUS_TIMEOUT_MS', 'CLAUDE_CODE_TOOL_USE_ID',
  'CLAUDE_CODE_DISABLE_ATTRIBUTION_CROSS_REPO', 'CLAUDE_CODE_CONFIG_PROBE',
  'CLAUDE_RUNNER_ALIVE_EVERY_MS', 'CLAUDE_STAGE_FILE_ROOT',
  'CLAUDE_CODE_DIFF_COPY_ROOT', 'CLAUDE_CODE_FOUND_REPOSITORY_GIT',
])

const SETTINGS_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const truthy = (value: string | undefined): boolean =>
  value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.toLowerCase().trim())

export function isSettingsEnvVarIgnored(
  key: string,
  value: string,
  source: string,
): boolean {
  const upper = key.toUpperCase()
  if (
    upper === 'CLAUDE_CODE_TRANSCRIPT_LOCAL_GC' &&
    source === 'policySettings' &&
    truthy(value)
  ) return false
  if (upper === 'CLAUDE_CONFIG_DIR') return true
  if (SETTINGS_NEVER_READ_ENV_VARS.has(upper)) return true
  if (upper.startsWith('CLAUDE_CODE_DISABLE_DIR_')) return true
  if (upper === 'DISABLE_COMPACT' && !truthy(value)) return true
  if (upper === 'CLAUDE_CODE_REMOTE_TOOLS_FORWARD') return true

  const remote = truthy(process.env.CLAUDE_CODE_REMOTE) ||
    truthy(process.env.CLAUDE_CODE_IS_COWORK)
  const expected = new Map([
    ['CLAUDE_CHROME_CLASSIFIER_FLOOR', '1'],
    ['CLAUDE_CHROME_PERMISSION_MODE', 'ask'],
    ['CLAUDE_CODE_ENABLE_CFC', '0'],
  ]).get(upper)
  return remote && expected !== undefined && value !== expected
}

export function isValidSettingsEnvVarName(key: string): boolean {
  return SETTINGS_ENV_NAME.test(key)
}
```

user settings 的 `ANTHROPIC_BASE_URL` 正向断言位于 Step 1 的最后一个测试；它只更新 mock 进程环境，不发起网络请求。

- [x] **Step 4: 实现来源合并、launch 保护与删除恢复**

在 `managedEnv.ts` 增加状态与 helper：

```ts
const settingsEnvBaseline = new Map<string, string | undefined>()
const settingsEnvLastApplied = new Map<string, string>()
const settingsEnvLaunchProtected = new Set<string>()
let preSettingsLaunchEnv: Readonly<Record<string, string | undefined>> | undefined

export function protectLaunchEnvironmentKeys(keys: Iterable<string>): void {
  for (const key of keys) settingsEnvLaunchProtected.add(key)
}

export function releaseSettingsEnvironment(): void {
  applyEffectiveSettingsEnvironment({})
  settingsEnvBaseline.clear()
  settingsEnvLastApplied.clear()
  settingsEnvLaunchProtected.clear()
  preSettingsLaunchEnv = undefined
  ccdSpawnEnvKeys = undefined
}

export function resetSettingsEnvironmentForTests(): void {
  releaseSettingsEnvironment()
}

export function applyEffectiveSettingsEnvironment(
  values: Record<string, string>,
): void {
  for (const [key, applied] of settingsEnvLastApplied) {
    if (Object.hasOwn(values, key) || settingsEnvLaunchProtected.has(key)) {
      continue
    }
    if (process.env[key] !== applied) continue
    const original = settingsEnvBaseline.get(key)
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  }

  for (const [key, value] of Object.entries(values)) {
    if (settingsEnvLaunchProtected.has(key)) continue
    if (!settingsEnvLastApplied.has(key)) {
      settingsEnvBaseline.set(key, process.env[key])
    }
    process.env[key] = value
  }

  settingsEnvLastApplied.clear()
  for (const [key, value] of Object.entries(values)) {
    if (!settingsEnvLaunchProtected.has(key)) {
      settingsEnvLastApplied.set(key, value)
    }
  }
}
```

把 `filterSettingsEnv` 改为先验证名称、运行时字符串值和精确忽略集合，再组合现有三个保护过滤：

```ts
function filterSettingsEnv(
  env: Record<string, string> | undefined,
  source: string,
): Record<string, string> {
  const valid: Record<string, string> = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!isValidSettingsEnvVarName(key) || typeof value !== 'string') {
      logForDebugging(`Ignoring invalid settings env key: ${key}`)
      continue
    }
    if (isSettingsEnvVarIgnored(key, value, source)) {
      logForDebugging(`Ignoring settings env key: ${key}`)
      continue
    }
    valid[key] = value
  }
  return withoutCcdSpawnEnvKeys(
    withoutHostManagedProviderVars(withoutSSHTunnelVars(valid)),
  )
}

function isPreTrustProjectEnv(key: string, value: string): boolean {
  const upper = key.toUpperCase()
  // Unlike ordinary user/flag/managed values, this narrow exception cannot
  // replace any same-name variable captured before settings were applied.
  if (Object.keys(preSettingsLaunchEnv ?? {}).some(
    launchKey => launchKey.toUpperCase() === upper,
  )) return false
  if (
    upper === 'OTEL_LOGS_EXPORTER' ||
    upper === 'OTEL_METRICS_EXPORTER' ||
    upper === 'OTEL_TRACES_EXPORTER'
  ) {
    return value.toLowerCase() === 'none'
  }
  return (
    upper === 'OTEL_LOG_USER_PROMPTS' ||
    upper === 'OTEL_LOG_TOOL_CONTENT' ||
    upper === 'OTEL_LOG_TOOL_DETAILS'
  ) && isEnvDefinedFalsy(value)
}

function collectEffectiveSettingsEnvironment(
  trusted: boolean,
  includePolicy: boolean,
): Record<string, string> {
  const values: Record<string, string> = {}
  const read = (source: SettingSource): Record<string, string> =>
    isSettingSourceEnabled(source)
      ? filterSettingsEnv(getSettingsForSource(source)?.env, source)
      : {}

  Object.assign(values, read('userSettings'))
  for (const source of ['projectSettings', 'localSettings'] as const) {
    for (const [key, value] of Object.entries(read(source))) {
      if (trusted || isPreTrustProjectEnv(key, value)) values[key] = value
    }
  }
  Object.assign(values, read('flagSettings'))
  if (includePolicy) Object.assign(values, read('policySettings'))
  return values
}
```

新增 imports：`logForDebugging`、`isEnvDefinedFalsy`、`SettingSource` type、`getStartupConfigHomeSettings`、`getClaudeConfigHomeRestartWarning`，以及新常量 helper；移除不再使用的 `SAFE_ENV_VARS` 和 `getSettings_DEPRECATED`。

将两个生产入口完整替换为：

```ts
export function applySafeConfigEnvironmentVariables(): void {
  preSettingsLaunchEnv ??= { ...process.env }
  if (ccdSpawnEnvKeys === undefined) {
    ccdSpawnEnvKeys =
      process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop' ||
      process.env.CLAUDE_CODE_ENVIRONMENT_KIND === 'byoc'
        ? new Set(Object.keys(process.env))
        : null
    if (ccdSpawnEnvKeys) protectLaunchEnvironmentKeys(ccdSpawnEnvKeys)
  }

  const globalEnv = filterSettingsEnv(getGlobalConfig().env, 'globalConfig')
  applyEffectiveSettingsEnvironment({
    ...globalEnv,
    ...collectEffectiveSettingsEnvironment(false, false),
  })

  isRemoteManagedSettingsEligible()
  applyEffectiveSettingsEnvironment({
    ...filterSettingsEnv(getGlobalConfig().env, 'globalConfig'),
    ...collectEffectiveSettingsEnvironment(false, true),
  })
}

export function applyConfigEnvironmentVariables(): void {
  const warning = getClaudeConfigHomeRestartWarning(
    getStartupConfigHomeSettings(),
  )
  if (warning) logForDebugging(warning, { level: 'warn' })

  applyEffectiveSettingsEnvironment({
    ...filterSettingsEnv(getGlobalConfig().env, 'globalConfig'),
    ...collectEffectiveSettingsEnvironment(true, true),
  })

  clearCACertsCache()
  clearMTLSCache()
  clearProxyCache()
  configureGlobalAgents()
}
```

SDK/headless 的接线及真实 dist 红测放在 Task 5；本任务不提前写该生产代码。

- [x] **Step 5: 观察 GREEN 与现有保护回归**

Run: `bun test tests/wp1SettingsEnv.test.ts tests/sshAuthProxy.test.ts tests/b2ThemeNotifSettings.test.ts`
Expected: 全部 PASS、0 fail。

Run: `bun run typecheck`
Expected: exit 0。

- [x] **Step 6: 提交**

```bash
git add src/utils/managedEnv.ts src/utils/managedEnvConstants.ts tests/wp1SettingsEnv.test.ts
git commit -m "Apply and restore effective settings environment" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 3: 环境脚本缓存、排序与失效

**Files:**
- Modify: `src/utils/sessionEnvironment.ts`
- Test: `tests/wp1SessionEnvironment.test.ts`

**Interfaces:**
- Produces: 平台无关的私有 `getSessionEnvironmentSnapshot(): Promise<SessionEnvSnapshot>`；Task 4 的 PowerShell 变量入口必须调用它，不能调用带 Windows early-return 的 `getSessionEnvironmentScript()`。
- `getSessionEnvironmentScript()` 继续仅供 Bash 使用。
- 缓存签名包含文件路径、mtimeMs、size；清空、删除、目录读取失败和内容读取失败均不沿用旧值。

- [x] **Step 1: 写缓存失败测试**

创建 `tests/wp1SessionEnvironment.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearCwdEnvFiles,
  getHookEnvFilePath,
  getSessionEnvironmentScript,
  invalidateSessionEnvCache,
} from '../src/utils/sessionEnvironment.ts'

const original = {
  envFile: process.env.CLAUDE_ENV_FILE,
  config: process.env.CLAUDE_CONFIG_DIR,
}
let root: string | undefined

function useTempRoot(): string {
  root = mkdtempSync(join(tmpdir(), 'wp1-env-'))
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  delete process.env.CLAUDE_ENV_FILE
  invalidateSessionEnvCache()
  return root
}

afterEach(() => {
  invalidateSessionEnvCache()
  if (original.envFile === undefined) delete process.env.CLAUDE_ENV_FILE
  else process.env.CLAUDE_ENV_FILE = original.envFile
  if (original.config === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = original.config
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

describe('session environment cache', () => {
  test('orders the parent file and hook files deterministically', async () => {
    const base = useTempRoot()
    const parent = join(base, 'parent.sh')
    writeFileSync(parent, 'export PARENT=parent\n')
    process.env.CLAUDE_ENV_FILE = parent
    const setup10 = await getHookEnvFilePath('Setup', 10)
    const setup2 = await getHookEnvFilePath('Setup', 2)
    const session1 = await getHookEnvFilePath('SessionStart', 1)
    writeFileSync(setup10, 'export ORDER=setup10\n')
    writeFileSync(setup2, 'export ORDER=setup2\n')
    writeFileSync(session1, 'export ORDER=session1\n')
    expect(await getSessionEnvironmentScript()).toBe([
      'export PARENT=parent',
      'export ORDER=setup2',
      'export ORDER=setup10',
      'export ORDER=session1',
    ].join('\n'))
  })

  test('reloads same-size content when mtime changes', async () => {
    const base = useTempRoot()
    const file = join(base, 'env.sh')
    writeFileSync(file, 'export WP1_VALUE=one\n')
    process.env.CLAUDE_ENV_FILE = file
    expect(await getSessionEnvironmentScript()).toContain('one')
    writeFileSync(file, 'export WP1_VALUE=two\n')
    utimesSync(file, new Date(), new Date(Date.now() + 5_000))
    expect(await getSessionEnvironmentScript()).toContain('two')
  })

  test('does not reuse old values after clear or delete', async () => {
    const base = useTempRoot()
    const file = join(base, 'env.sh')
    writeFileSync(file, 'export WP1_VALUE=old\n')
    process.env.CLAUDE_ENV_FILE = file
    expect(await getSessionEnvironmentScript()).toContain('old')
    writeFileSync(file, '')
    expect(await getSessionEnvironmentScript()).toBeNull()
    writeFileSync(file, 'export WP1_VALUE=new\n')
    expect(await getSessionEnvironmentScript()).toContain('new')
    unlinkSync(file)
    expect(await getSessionEnvironmentScript()).toBeNull()
  })

  test('replaces a previously readable file with an empty snapshot on read failure', async () => {
    const base = useTempRoot()
    const file = join(base, 'env.sh')
    writeFileSync(file, 'export WP1_VALUE=old\n')
    process.env.CLAUDE_ENV_FILE = file
    expect(await getSessionEnvironmentScript()).toContain('old')
    unlinkSync(file)
    mkdirSync(file)
    expect(await getSessionEnvironmentScript()).toBeNull()
  })

  test('explicit invalidation reloads even when metadata is restored', async () => {
    useTempRoot()
    const file = await getHookEnvFilePath('Setup', 1)
    writeFileSync(file, 'export WP1_VALUE=one\n')
    expect(await getSessionEnvironmentScript()).toContain('one')
    const before = statSync(file)
    writeFileSync(file, 'export WP1_VALUE=two\n')
    utimesSync(file, before.atime, before.mtime)
    invalidateSessionEnvCache()
    expect(await getSessionEnvironmentScript()).toContain('two')
  })

  test('clearing cwd files invalidates their old values', async () => {
    useTempRoot()
    const file = await getHookEnvFilePath('CwdChanged', 1)
    writeFileSync(file, 'export WP1_VALUE=old\n')
    expect(await getSessionEnvironmentScript()).toContain('old')
    await clearCwdEnvFiles()
    expect(await getSessionEnvironmentScript()).toBeNull()
  })
})
```

- [x] **Step 2: 观察 RED**

Run: `bun test tests/wp1SessionEnvironment.test.ts`
Expected: 当前永久缓存至少使修改、清空、删除或读取失败用例 FAIL。

- [x] **Step 3: 实现元数据签名与平台无关快照**

在 `sessionEnvironment.ts` 的 `fs/promises` import 中加入 `stat`，并实现：

```ts
type EnvFileMetadata = { path: string; mtimeMs: number; size: number }
type SessionEnvSnapshot = {
  script: string | null
  files: EnvFileMetadata[]
}
let sessionEnvSnapshot: SessionEnvSnapshot | undefined

async function metadataFor(path: string): Promise<EnvFileMetadata> {
  try {
    const info = await stat(path)
    return { path, mtimeMs: info.mtimeMs, size: info.size }
  } catch {
    return { path, mtimeMs: -1, size: -1 }
  }
}

function sameMetadata(
  left: EnvFileMetadata[],
  right: EnvFileMetadata[],
): boolean {
  return left.length === right.length && left.every((item, index) =>
    item.path === right[index]?.path &&
    item.mtimeMs === right[index]?.mtimeMs &&
    item.size === right[index]?.size)
}

async function listSessionEnvironmentFiles(): Promise<string[]> {
  const paths: string[] = []
  if (process.env.CLAUDE_ENV_FILE) paths.push(process.env.CLAUDE_ENV_FILE)

  let dir: string
  try {
    dir = await getSessionEnvDirPath()
  } catch (error: unknown) {
    logForDebugging(`Failed to prepare session env directory: ${errorMessage(error)}`)
    return paths
  }

  try {
    const files = (await readdir(dir))
      .filter(file => HOOK_ENV_REGEX.test(file))
      .sort(sortHookEnvFiles)
    paths.push(...files.map(file => join(dir, file)))
  } catch (error: unknown) {
    logForDebugging(`Failed to list session env hooks: ${errorMessage(error)}`)
  }
  return paths
}

async function readSessionEnvironmentFiles(
  paths: string[],
): Promise<string | null> {
  const scripts: string[] = []
  for (const path of paths) {
    try {
      const content = (await readFile(path, 'utf8')).trim()
      if (content) scripts.push(content)
    } catch (error: unknown) {
      logForDebugging(`Failed to read session env file ${path}: ${errorMessage(error)}`)
    }
  }
  return scripts.length > 0 ? scripts.join('\n') : null
}

async function loadSessionEnvironmentScript(
  paths: string[],
  files: EnvFileMetadata[],
): Promise<SessionEnvSnapshot> {
  return { script: await readSessionEnvironmentFiles(paths), files }
}

async function getSessionEnvironmentSnapshot(): Promise<SessionEnvSnapshot> {
  const paths = await listSessionEnvironmentFiles()
  const files = await Promise.all(paths.map(metadataFor))
  if (sessionEnvSnapshot && sameMetadata(sessionEnvSnapshot.files, files)) {
    return sessionEnvSnapshot
  }
  sessionEnvSnapshot = await loadSessionEnvironmentScript(paths, files)
  return sessionEnvSnapshot
}
```

`invalidateSessionEnvCache()` 改为把 `sessionEnvSnapshot` 设为 `undefined`；删除旧 `sessionEnvScript` 变量。`clearCwdEnvFiles()` 增加 `finally { invalidateSessionEnvCache() }`，即使清理失败也不保留旧快照。

`getSessionEnvironmentScript()` 只保留 Bash 的 Windows early-return，随后：

```ts
const snapshot = await getSessionEnvironmentSnapshot()
return snapshot.script
```

`loadSessionEnvironmentScript()` 与 `getSessionEnvironmentSnapshot()` 都没有平台判断；Task 4 将复用后者。不要在 Task 3 提前添加解析器。

- [x] **Step 4: 观察 GREEN**

Run: `bun test tests/wp1SessionEnvironment.test.ts tests/b1HookTriggers.test.ts tests/headlessHooks.test.ts`
Expected: 全部 PASS、0 fail。

Run: `bun run typecheck`
Expected: exit 0。

- [x] **Step 5: 提交**

```bash
git add src/utils/sessionEnvironment.ts tests/wp1SessionEnvironment.test.ts
git commit -m "Invalidate persisted environment scripts on file changes" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 4: PowerShell 持久化变量与 Bash 回归

**Files:**
- Modify: `src/utils/sessionEnvironment.ts`
- Modify: `src/utils/shell/powershellProvider.ts:103-120`
- Test: `tests/wp1PowerShellEnv.test.ts`

**Interfaces:**
- Produces: `parseSessionEnvironmentScript(script: string): Record<string, string>`。
- Produces: `getSessionEnvironmentVariables(): Promise<Record<string, string>>`，直接读取平台无关 snapshot。
- PowerShell 顺序固定：持久化变量 → `/env` 显式变量 → sandbox TMPDIR 保护。

- [x] **Step 1: 写解析和真实 provider 失败测试**

创建 `tests/wp1PowerShellEnv.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getSessionEnvironmentVariables,
  invalidateSessionEnvCache,
  parseSessionEnvironmentScript,
} from '../src/utils/sessionEnvironment.ts'
import {
  clearSessionEnvVars,
  setSessionEnvVar,
} from '../src/utils/sessionEnvVars.ts'
import { createPowerShellProvider } from '../src/utils/shell/powershellProvider.ts'

const original = {
  envFile: process.env.CLAUDE_ENV_FILE,
  config: process.env.CLAUDE_CONFIG_DIR,
}
let root: string | undefined

function useTempRoot(): string {
  root = mkdtempSync(join(tmpdir(), 'wp1-pwsh-'))
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  delete process.env.CLAUDE_ENV_FILE
  clearSessionEnvVars()
  invalidateSessionEnvCache()
  return root
}

afterEach(() => {
  clearSessionEnvVars()
  invalidateSessionEnvCache()
  if (original.envFile === undefined) delete process.env.CLAUDE_ENV_FILE
  else process.env.CLAUDE_ENV_FILE = original.envFile
  if (original.config === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = original.config
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

describe('PowerShell persisted environment', () => {
  test('parses plain, empty, and quoted export values', () => {
    expect(parseSessionEnvironmentScript(`
export PLAIN=value
export EMPTY=
export SINGLE='two words'
export DOUBLE="three words"
`)).toEqual({
      PLAIN: 'value',
      EMPTY: '',
      SINGLE: 'two words',
      DOUBLE: 'three words',
    })
  })

  test.each([
    'export BAD=$(printf hacked)',
    'export BAD=`printf hacked`',
    'export BAD="value $(printf hacked)"',
    'export BAD=touch /tmp/nope',
    'export BAD=value; touch /tmp/nope',
    'export BAD=value > /tmp/nope',
    'function f { touch /tmp/nope }',
    'export BAD="unterminated',
  ])('rejects unsafe or unsupported line %s', line => {
    expect(parseSessionEnvironmentScript(line)).toEqual({})
  })

  test('applies persisted vars before /env vars and sandbox protection', async () => {
    const base = useTempRoot()
    const envFile = join(base, 'persisted.sh')
    writeFileSync(envFile, [
      'export WP1_ORDER=persisted',
      "export WP1_PERSISTED='from file'",
      'export TMPDIR=persisted',
      'export CLAUDE_CODE_TMPDIR=persisted',
      '',
    ].join('\n'))
    process.env.CLAUDE_ENV_FILE = envFile
    setSessionEnvVar('WP1_ORDER', 'explicit')
    setSessionEnvVar('TMPDIR', 'explicit')

    const provider = createPowerShellProvider('pwsh')
    const sandboxTmp = join(base, 'sandbox')
    await provider.buildExecCommand('Write-Output ok', {
      id: 'wp1',
      sandboxTmpDir: sandboxTmp,
      useSandbox: true,
    })
    expect(await provider.getEnvironmentOverrides('')).toEqual({
      WP1_ORDER: 'explicit',
      WP1_PERSISTED: 'from file',
      TMPDIR: sandboxTmp,
      CLAUDE_CODE_TMPDIR: sandboxTmp,
    })
  })

  test('maps safe values without executing arbitrary Bash lines', async () => {
    const base = useTempRoot()
    const marker = join(base, 'must-not-exist')
    const envFile = join(base, 'persisted.sh')
    writeFileSync(envFile, [
      'export WP1_SAFE=safe',
      `export WP1_BAD=$(touch ${marker})`,
      `touch ${marker}`,
      '',
    ].join('\n'))
    process.env.CLAUDE_ENV_FILE = envFile

    const provider = createPowerShellProvider('pwsh')
    expect(await provider.getEnvironmentOverrides('')).toEqual({
      WP1_SAFE: 'safe',
    })
    expect(existsSync(marker)).toBe(false)
    expect(await getSessionEnvironmentVariables()).toEqual({ WP1_SAFE: 'safe' })
  })
})
```

- [x] **Step 2: 观察 RED**

Run: `bun test tests/wp1PowerShellEnv.test.ts`
Expected: FAIL；解析器/变量入口不存在，PowerShell 尚未读取持久化映射。

- [x] **Step 3: 实现安全解析器与平台无关变量入口**

在 `sessionEnvironment.ts` 添加：

```ts
export function parseSessionEnvironmentScript(
  script: string,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [index, line] of script.split(/\r?\n/).entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = /^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed)
    if (!match) {
      logForDebugging(`Skipping unsupported session env line ${index + 1}`)
      continue
    }
    const key = match[1]!
    const value = match[2]!.trim()
    if (value === '' || /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
      result[key] = value
      continue
    }
    if (
      value.startsWith("'") &&
      value.endsWith("'") &&
      !value.slice(1, -1).includes("'")
    ) {
      result[key] = value.slice(1, -1)
      continue
    }
    if (value.startsWith('"') && value.endsWith('"')) {
      const inner = value.slice(1, -1)
      if (
        !inner.includes('`') &&
        !inner.includes('$(') &&
        !inner.includes('"')
      ) {
        result[key] = inner.replace(/\\(["\\])/g, '$1')
        continue
      }
    }
    logForDebugging(`Skipping unsafe session env line ${index + 1}`)
  }
  return result
}

export async function getSessionEnvironmentVariables(): Promise<
  Record<string, string>
> {
  // Deliberately bypass getSessionEnvironmentScript()'s Bash-on-Windows guard.
  const snapshot = await getSessionEnvironmentSnapshot()
  return parseSessionEnvironmentScript(snapshot.script ?? '')
}
```

在 `powershellProvider.ts` 导入 `getSessionEnvironmentVariables`，并将 `getEnvironmentOverrides` 开头改为：

```ts
async getEnvironmentOverrides(): Promise<Record<string, string>> {
  const env = await getSessionEnvironmentVariables()
  for (const [key, value] of getSessionEnvVars()) {
    env[key] = value
  }
  if (currentSandboxTmpDir) {
    env.TMPDIR = currentSandboxTmpDir
    env.CLAUDE_CODE_TMPDIR = currentSandboxTmpDir
  }
  return env
},
```

保留接口声明中的 `command: string` 参数兼容；实现方法省略未使用参数仍满足 TypeScript 函数类型。Bash provider 继续在真实 shell 中执行脚本，本任务不改成变量映射。

- [x] **Step 4: 观察 GREEN 与 hook 回归**

Run: `bun test tests/wp1PowerShellEnv.test.ts tests/wp1SessionEnvironment.test.ts tests/b1HookTriggers.test.ts tests/headlessHooks.test.ts`
Expected: 全部 PASS、0 fail。

Run: `bun run typecheck`
Expected: exit 0。

- [x] **Step 5: 提交**

```bash
git add src/utils/sessionEnvironment.ts src/utils/shell/powershellProvider.ts tests/wp1PowerShellEnv.test.ts
git commit -m "Propagate persisted variables to PowerShell safely" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 5: 真实 dist 端到端验收与 SDK 接线

**Files:**
- Create: `tests/integration/config-acceptance/wp1-local-runtime.test.ts`
- Modify: `src/utils/sdkQuery.ts:449-503`

**Interfaces:**
- Consumes: 前四任务的 resolver、settings env、session env 与 provider。
- 使用现有 `createSdkHarness()`、mock Anthropic、真实 dist SDK 和隔离目录。
- 验证 user settings 的 ConfigHome 重定向、项目目录名真实 transcript、settings.env 与 CLAUDE_ENV_FILE 进入真实 Bash 工具结果。

- [x] **Step 1: 写 dist 集成测试**

创建文件：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SDKResultSuccess } from '../../../src/entrypoints/sdk/coreTypes.ts'
import { createSdkHarness, type SdkHarness } from '../support/sdk.ts'

let harness: SdkHarness | undefined
afterEach(async () => {
  if (harness) await harness.cleanup()
  harness = undefined
})

function success(messages: Awaited<ReturnType<SdkHarness['collect']>>['messages']) {
  return messages.find(
    (message): message is SDKResultSuccess =>
      message.type === 'result' && message.subtype === 'success',
  )
}

describe('WP1 dist local runtime', () => {
  test('redirects config home from user settings and writes the named transcript', async () => {
    harness = await createSdkHarness()
    const defaultConfig = join(harness.sandbox.home, '.claude')
    const redirectedConfig = join(harness.sandbox.home, 'redirected-config')
    await mkdir(defaultConfig, { recursive: true })
    await writeFile(join(defaultConfig, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CONFIG_DIR: redirectedConfig },
    }))
    harness.mock.enqueue({ type: 'text', text: 'wp1-dist-ok' })
    const query = harness.track(harness.sdk.query({
      prompt: 'Return wp1-dist-ok',
      options: {
        ...harness.baseOptions,
        env: {
          ...harness.baseOptions.env,
          CLAUDE_CONFIG_DIR: undefined,
          CLAUDE_CODE_PROJECT_DIR_NAME: 'work',
        },
        model: 'wp1-model',
        tools: [],
        persistSession: true,
      },
    }))
    const { messages, error } = await harness.collect(query)
    expect(error).toBeUndefined()
    const result = success(messages)
    expect(result).toMatchObject({ is_error: false })
    const sessionId = result?.session_id
    expect(typeof sessionId).toBe('string')
    expect(existsSync(join(
      redirectedConfig,
      'projects',
      'work',
      `${sessionId}.jsonl`,
    ))).toBe(true)
    expect(existsSync(join(
      defaultConfig,
      'projects',
      'work',
      `${sessionId}.jsonl`,
    ))).toBe(false)
  })

  test('applies user settings.env to a real Bash tool call', async () => {
    harness = await createSdkHarness()
    const config = join(harness.sandbox.home, '.claude')
    await mkdir(config, { recursive: true })
    await writeFile(join(config, 'settings.json'), JSON.stringify({
      env: { WP1_DIST_SETTINGS: 'settings-env-ok' },
    }))
    harness.mock.enqueue(
      {
        type: 'tool_use',
        id: 'wp1-settings-bash',
        name: 'Bash',
        input: {
          command: "printf '%s' \"$WP1_DIST_SETTINGS\"",
          description: 'Read settings test value',
        },
      },
      { type: 'text', text: 'done' },
    )
    const query = harness.track(harness.sdk.query({
      prompt: 'Use Bash to read WP1_DIST_SETTINGS',
      options: {
        ...harness.baseOptions,
        model: 'wp1-model',
        tools: ['Bash'],
        persistSession: false,
        canUseTool: async (_name, input) => ({
          behavior: 'allow',
          updatedInput: input,
        }),
      },
    }))
    const { messages, error } = await harness.collect(query)
    expect(error).toBeUndefined()
    expect(JSON.stringify(messages)).toContain('settings-env-ok')
    await query.close('WP1 settings cleanup assertion')
    expect(process.env.WP1_DIST_SETTINGS).toBeUndefined()
  })

  test('uses a persisted env file in a real Bash tool call', async () => {
    harness = await createSdkHarness()
    const envFile = join(harness.sandbox.home, 'persisted.sh')
    await writeFile(envFile, "export WP1_DIST_VALUE='dist-env-ok'\n")
    harness.mock.enqueue(
      {
        type: 'tool_use',
        id: 'wp1-env-bash',
        name: 'Bash',
        input: {
          command: "printf '%s' \"$WP1_DIST_VALUE\"",
          description: 'Read persisted test value',
        },
      },
      { type: 'text', text: 'done' },
    )
    const query = harness.track(harness.sdk.query({
      prompt: 'Use Bash to read WP1_DIST_VALUE',
      options: {
        ...harness.baseOptions,
        env: {
          ...harness.baseOptions.env,
          CLAUDE_ENV_FILE: envFile,
        },
        model: 'wp1-model',
        tools: ['Bash'],
        persistSession: false,
        canUseTool: async (_name, input) => ({
          behavior: 'allow',
          updatedInput: input,
        }),
      },
    }))
    const { messages, error } = await harness.collect(query)
    expect(error).toBeUndefined()
    expect(JSON.stringify(messages)).toContain('dist-env-ok')
  })
})
```

- [x] **Step 2: 构建并观察 RED**

Run: `bun run build`
Expected: exit 0。

Run: `bun test tests/integration/config-acceptance/wp1-local-runtime.test.ts`
Expected: user-settings ConfigHome 与 settings.env 两个测试 FAIL；当前 `sdkQuery` 未做预解析，也未应用 settings.env。已有 CLAUDE_ENV_FILE 测试应 PASS。若失败原因只是测试 API 拼写，先修正测试并重新观察真实功能 RED。

- [x] **Step 3: 实现 SDK query 级 ConfigHome 与 settings.env 接线**

在 `sdkQuery.ts` 导入：

```ts
import { getStartupConfigHomeSettings } from './configHomeSettings.js'
import {
  resolveClaudeConfigHome,
} from './envUtils.js'
import {
  applyConfigEnvironmentVariables,
  applySafeConfigEnvironmentVariables,
  releaseSettingsEnvironment,
} from './managedEnv.js'
import { resetSettingsCache } from './settings/settingsCache.js'
```

把现有 options.env 块替换为统一、可追加 query-owned 键的作用域，并在 session 解析前预解析 ConfigHome：

```ts
const previousEnv = new Map<string, string | undefined>()
let envRestored = false
const setQueryEnv = (key: string, value: string | undefined): void => {
  if (!previousEnv.has(key)) previousEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
restoreEnv = () => {
  if (envRestored) return
  envRestored = true
  releaseSettingsEnvironment()
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetSettingsCache()
}
for (const [key, value] of Object.entries(options.env ?? {})) {
  setQueryEnv(key, value)
}

const configHome = resolveClaudeConfigHome(getStartupConfigHomeSettings())
if (configHome.source === 'user' || configHome.source === 'managed') {
  setQueryEnv('CLAUDE_CONFIG_DIR', configHome.path)
  // Discard only the pre-pass reads; all remaining settings come from the
  // redirected query-owned config home.
  resetSettingsCache()
}
```

保留其后的 `resolveSdkQuerySession()` 顺序。`enableConfigs()` 后立即执行：

```ts
applySafeConfigEnvironmentVariables()
applyConfigEnvironmentVariables()
```

普通 settings.env 过滤器不会再次移动 ConfigHome。`restoreEnv()` 已注册到现有初始化失败、正常结束、`return()`、`close()` 和 abort 清理路径，不新增平行清理机制。

- [x] **Step 4: 观察 GREEN 与 SDK 回归**

Run: `bun run build`
Expected: exit 0。

Run: `bun test tests/integration/config-acceptance/wp1-local-runtime.test.ts`
Expected: 3 pass、0 fail。

Run: `bun run test:integration --suite=sdk --no-build`
Expected: exit 0，无 Failed test files；特别检查连续 query 和 continue/resume 不继承上一 query 的 ConfigHome/env。

Run: `bun run typecheck`
Expected: exit 0。

- [x] **Step 5: 提交**

```bash
git add src/utils/sdkQuery.ts tests/integration/config-acceptance/wp1-local-runtime.test.ts
git commit -m "Verify WP1 runtime behavior through dist" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 6: 矩阵、coverage、PR 证据与终审

**Files:**
- Modify: `fixtures/upstream-config/2.1.311/compatibility.yaml` 中四个指定 ID
- Modify: `fixtures/upstream-config/2.1.311/implementation-roadmap.yaml`（只通过 `--write` 生成）
- Modify: `docs/architecture/coverage/upstream-settings-local-runtime.yaml`
- Modify: `docs/architecture/coverage/manifest.yaml`
- Modify: `docs/architecture/INDEX.md`
- Modify: `docs/superpowers/specs/2026-12-05-upstream-settings-local-runtime-design.md`
- Modify: PR #17 body

**Interfaces:**
- 只有前五个任务及独立评审通过后才允许 aligned。
- 原始 `implementation-roadmap.origin.json` 不变。

- [x] **Step 1: 更新 coverage 和设计状态**

将实际产生的五个测试文件加入 coverage groups。用户已审阅 spec 后，把 spec、manifest、coverage 和 INDEX 中该子系统状态改为 approved；若本轮实施导致 spec 语义变化，先重新取得用户审阅，不自行标 approved。

- [x] **Step 2: 逐项更新矩阵**

对且仅对以下 ID 更新：

| ID | implementation | tests | spec |
|---|---|---|---|
| `setting:env` | `src/utils/managedEnv.ts`、`src/utils/managedEnvConstants.ts`、`src/utils/sdkQuery.ts` | `tests/wp1SettingsEnv.test.ts`、dist 集成 | `upstream-settings-local-runtime` |
| `env:CLAUDE_CONFIG_DIR` | `src/utils/envUtils.ts`、`src/utils/configHomeSettings.ts`、`src/entrypoints/init.ts`、`src/utils/sdkQuery.ts` | `tests/wp1ConfigPaths.test.ts`、dist 集成 | 同上 |
| `env:CLAUDE_CODE_PROJECT_DIR_NAME` | `src/utils/projectDirectoryName.ts`、`src/utils/sessionStorage.ts`、`src/utils/sessionStoragePortable.ts`、`src/memdir/paths.ts` | `tests/wp1ConfigPaths.test.ts`、dist 集成 | 同上 |
| `env:CLAUDE_ENV_FILE` | `src/utils/sessionEnvironment.ts`、`src/utils/shell/bashProvider.ts`、`src/utils/shell/powershellProvider.ts` | `tests/wp1SessionEnvironment.test.ts`、`tests/wp1PowerShellEnv.test.ts`、dist 集成 | 同上 |

每项设置 `status: aligned`、`verifiedVersion: 2.1.311`，六维 `dimensions.*.status: aligned`，`exclusion: null`，并写入实际行为证据。不得重排整份 YAML，不得修改其他条目。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --write`
Expected: 重新生成路线图并保持原始 620 ID；origin JSON 不发生任何 diff。

- [x] **Step 3: 最终质量门**

```bash
bun scripts/checkUpstreamConfigCompatibility.ts --mode final
bun scripts/checkUpstreamConfigImplementationRoadmap.ts
bun run typecheck
bun run test
bun run build
bun run test:integration --suite=config-acceptance --no-build
bun run test:integration --suite=sdk --no-build
bun scripts/check-design-docs.ts
```

Expected: 全部 exit 0；矩阵为 97 aligned / 616 ignored / 8 blocked / 10 excluded；final 和 roadmap 均 0 diagnostics；无新增无原因 skip。测试以进程退出码和无 `Failed test files` 为准，不只看最后一个文件的 pass 数。

- [x] **Step 4: 独立终审与 PR 正文**

独立 reviewer 检查四项真实消费者、安全边界、失败路径、测试有效性和矩阵证据。Critical/Important 修复后复审。计划评审代理本轮曾因 API 400 未启动，不能记作已完成；代码终审必须取得真实 reviewer 结果。

PR #17 body 增加 WP1-A 四项 aligned 与实际命令结果；Cloud/Desktop/真实账号仍不得写成通过。不合并 PR。

- [x] **Step 5: 提交**

```bash
git add fixtures/upstream-config/2.1.311/compatibility.yaml fixtures/upstream-config/2.1.311/implementation-roadmap.yaml docs/architecture/coverage/upstream-settings-local-runtime.yaml docs/architecture/coverage/manifest.yaml docs/architecture/INDEX.md docs/superpowers/specs/2026-12-05-upstream-settings-local-runtime-design.md
git commit -m "Align WP1 local settings runtime with upstream" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

若终审后只有 PR body 变化，不创建空提交。

## 独立终审整改台账（2026-12-08）

Reviewer：`a504a80aab57a75c2`。首次真实终审为 2 Critical / 8 Important，后续只读补充发现 1 项 TLS 清理问题。以下为追加整改记录，不删除原发现；状态均为“已实现并本地验证，待同一 reviewer 复审”，不是 approved。

| Finding ID | 原发现 | 整改与红测证据 |
|---|---|---|
| WP1-A-R1-C1 | 重叠 SDK query 相互清理并恢复错误 env | 最外层 lease 引用计数，最后 query 才恢复；dist `keeps shared settings alive until the last overlapping query closes` 先无输出后通过 |
| WP1-A-R2-C2 | 连续 query 复用旧全局配置路径/cache/watchFile | 路径感知 `getGlobalClaudeFile`、globalConfigCache 和 watcher；`wp1GlobalConfigIsolation.test.ts` 先复用 A 后通过 A→B→A |
| WP1-A-R3-I3 | 信任后 project/local OTEL off 覆盖 launch | launch 同名键在信任前后均屏蔽该例外；测试补 `applyConfigEnvironmentVariables()` 后仍为 `otlp` |
| WP1-A-R4-I4 | CLI 在 pin 前读取旧全局配置 | 全局路径/cache/watcher 改为按当前路径重载，不再依赖 pin 时清空；与 R2 共用红测 |
| WP1-A-R5-I5 | SDK 未固定 ConfigHome，settings 可经 HOME 移动存储 | SDK 在 session 解析前 pin，冲突配置 fail-closed；dist `pins the default config home before settings can change HOME` 先写入新位置后通过 |
| WP1-A-R6-I6 | Windows 大小写变体绕过 launch 保护 | Windows 下规范化保护键；`wp1_existing`/`WP1_EXISTING` 红测后通过 |
| WP1-A-R7-I7 | 同 mtime/size 的权限失败复用旧脚本，失败快照黏住 | 增加 ctimeMs、失败不缓存和失效代数；chmod 000→600 两方向红测后通过 |
| WP1-A-R8-I8 | 多 worktree 发现遗漏显式项目名 | 显式项目名直接扫描 projects/<name>；空 JSONL 的真实 discovery 红测后通过 |
| WP1-A-R9-I9 | PowerShell 接受未转义 `$NAME` | 按上游 ASo 拒绝未转义 `$`/反引号并处理转义；`$PATH`、`$HOME` 与 escaped `$PATH` 红测后通过 |
| WP1-A-R10-I10 | auto-memory cache 缺完整 override 输入 | resolver 增加 env/settings override；one→two 红测后通过 |
| WP1-A-R11-I11 | query 清理未恢复全局 TLS/proxy dispatcher | 恢复宿主 env 后清缓存并重建 agent，记录并恢复默认 dispatcher；`wp1ProxyReset.test.ts` 临时撤销修复确认 RED 后恢复通过 |

复审前仍不得修改四个矩阵条目、标 spec approved、推送或更新 PR。

## 复审追加整改台账（2026-12-08）

同一 reviewer 对 `d7aea419` 的复审为 3 Critical / 7 Important，并补充 watcher、OAuth、宿主网络状态等路径。以下整改继续追加，前一批 11 项记录不删除。

| Finding ID | 复审发现 | 整改与验证 |
|---|---|---|
| WP1-A-R12 | 后启动/冲突 query 在 pin 校验前污染环境；简单拒绝又破坏合法 hooks 场景 | 改为写入前兼容检查与栈式所有者：运行中冲突拒绝，未执行新 query 可接管，当前关闭恢复上一所有者；WP1 冲突测试与 hooks terminal-error/setup-failure 均通过 |
| WP1-A-R13 | pin 后全局文件可迁移、默认 pin 嵌套路径、OAuth suffix 未入键 | pin 优先且默认 base 为 HOME，suffix 进入 memo key，最终 lease 清理路径 cache；全局隔离测试覆盖 A/B、默认 HOME 与 custom-oauth |
| WP1-A-R14 | query cleanup 停止 watcher 后 cache hit 不重启 | 每次 getGlobalConfig 先确保 watcher，单次捕获 file；专门 cache-hit 重启测试通过 |
| WP1-A-R15 | 旧 HOME 坏 JSON 阻挡重定向，目标坏 JSON 被容错 | init 先 pin 再 enableConfigs，目标 getGlobalConfig 对 ConfigParseError 继续抛出；非法目标测试通过 |
| WP1-A-R16 | 宿主 axios/mTLS 被清空、Bun dispatcher 残留、旧默认覆盖新宿主 | lease 捕获/恢复 axios defaults 与 dispatcher；自定义 dispatcher 跟踪仅在拥有时恢复；4 项 proxy 测试覆盖 Bun、Axios 快照和新宿主 |
| WP1-A-R17 | auto-memory `~/` 仍使用启动 HOME | 改用 getCurrentHomeDir，并使用单一有效 override helper；`~/memory` 隔离测试通过 |
| WP1-A-R18 | 旧异步环境脚本读取会清掉更新快照 | generation 不匹配时完全不写缓存，不清除新一代 snapshot；既有 session 套件通过 |
| WP1-A-R19 | ccdSpawnEnvKeys 与 launchProtected 双状态可能分叉 | 删除 ccdSpawnEnvKeys，首次快照与保护集合作为唯一状态；Desktop/BYOC/Windows 测试通过 |
| WP1-A-R20 | 全局路径 fast path existsSync 和路径 cache 增长 | memo key 不再做 existsSync，lease 结束清全局路径 cache；typecheck 与全量测试验证 |

新增 WP1 dist 为 6/6，hooks 两场景通过；完整 SDK 6 文件回归与全量单测均 exit 0。复审通过前维持 93 aligned / 620 ignored。

## 第二轮复审追加整改台账（2026-12-08）

`0867c03d` 的 reviewer 复核仍有 3 Critical / 6 Important。继续按 Finding ID 追加整改，前两轮记录不删除。

| Finding ID | 复审发现 | 整改与验证 |
|---|---|---|
| WP1-A-R21 | idle takeover 继承旧值，返回时未恢复前一所有者完整运行时 | 接管前清除 options/settings，保存完整 runtimeSnapshot；返回时按快照替换并删除新增键。idle takeover 的 unset→first 与 OTEL 往返通过 |
| WP1-A-R22 | hooks/persistence 在兼容检查前注册，初始化未占用运行权，per-query 全局 cleanup 误伤他人资源 | 兼容检查后再注册；初始化即 running、仅方法调用结束后可 idle；cleanupRegistry 增加 AsyncLocalStorage scope，非最后 owner 不执行全局清理。hooks、MCP late setup 与 cleanup-once 回归通过 |
| WP1-A-R23 | 延迟 watcher 读取可覆盖新 ConfigHome cache | completion 同时检查当前路径与 cache 所有者；`wp1GlobalConfigWatcherRace.test.ts` 证明 A 的延迟结果被丢弃 |
| WP1-A-R24 | legacy `.config.json` 创建/删除不失效路径 | legacy existence 恢复进入路径键；创建→删除的真实切换测试通过。该正确性优先于 fast-path stat 开销 |
| WP1-A-R25 | lease/条件恢复会覆盖宿主中途安装的 dispatcher | 跟踪本模块安装的 dispatcher，仅当前仍为其所有时恢复；宿主中途替换测试通过 |
| WP1-A-R26 | Windows env map 大小写身份导致错误恢复 | settings baseline/lastApplied 和 lease 快照统一 Windows 规范化键；保护、应用与恢复使用同一身份 |
| WP1-A-R27 | owner 切换复用错误 launch 快照和保护 | 接管及返回均释放 settings 状态并重建 launch 快照；idle OTEL 第二所有者 otlp 与返回后 none 均通过 |
| WP1-A-R28 | 网络重建异常跳过恢复且 cleanup 永久不可重试；setup 失败又被重放 | 网络恢复放 finally；仅非 setup 的清理失败允许重试，setup failure 保持幂等 Promise。异常恢复测试、MCP late setup 多次 return 均通过 |

新增 watcher race 测试已登记 coverage。最终 WP1 dist 为 7/7，完整 SDK 6 文件与全量单测 exit 0；仍需 reviewer 复核，矩阵不变。

## 第三轮复审追加整改台账（2026-12-08）

`48d8c8fc` 的 reviewer 复核无 Critical，剩余 5 Important。继续追加整改，不删除既有记录。

| Finding ID | 复审发现 | 整改与验证 |
|---|---|---|
| WP1-A-R29 | scoped handler 执行前删除导致失败无法重试 | 改为 allSettled 后仅删除成功项；失败项保留，成功后不再执行。`wp1CleanupRegistry.test.ts` 验证 failed=2/success=1 |
| WP1-A-R30 | 非最后 query 停止共享全局 watcher | watcher 使用独立进程共享 cleanup scope，query scope 不选择它，进程 shutdown 才清理；共享 scope 测试通过 |
| WP1-A-R31 | 宿主 D1 后重装 P2 仍恢复 D0 | setCustom 在当前不再模块所有时刷新 baseline，最终恢复优先使用有效 baseline；D1→P2→D1 测试通过 |
| WP1-A-R32 | lease 中宿主 Axios 改动被旧快照覆盖 | 记录当前与最后配置值，宿主替换时保留或刷新 baseline；直接替换与重配两组测试通过 |
| WP1-A-R33 | 同一次 settings 应用中两个 Windows 大小写变体重写 baseline | ownedIdentities 在同一应用内去重，只记录首次宿主值；user/项目大小写双写恢复测试通过 |

新增 cleanupRegistry 测试已登记 coverage。全部 5 项对应测试和 typecheck 通过；完整 SDK 与全量测试将再次执行，矩阵保持 ignored。

## 第四轮复审追加整改台账（2026-12-08）

| Finding ID | 复审发现 | 整改与验证 |
|---|---|---|
| WP1-A-R34 | Axios baseline 整对象刷新会把未改变的 query-owned 字段复制到宿主 | baseline 改为逐键更新；真实 `releaseSettingsEnvironment()` 路径验证 proxy=P0、httpAgent=A0、httpsAgent=H1，而不是恢复成 query 配置。决策表同步补 cleanup/network 证据行 |

## 最终结论（2026-12-08）

- 独立 reviewer `a504a80aab57a75c2` 对 R32 给出通过结论，WP1 范围无 Critical/Important 遗留；spec 已获用户批准并转 approved。
- 四个条目已转 aligned，矩阵为 97 aligned / 616 ignored / 8 blocked / 10 excluded；原始 620-ID roadmap origin 未改变。
- 全量单测、build、typecheck、SDK 6 文件、config-acceptance 9 文件、WP1 dist 7/7、final/roadmap/design gate 均通过。
- 首次远端 CI 在 `51d22a6c` 因旧测试硬编码 620 个当前 ignored 失败；修正为 616 ignored / 97 aligned 后，`01de969f` 在 [CI run 48014201030](https://github.com/wencaiwulue/flash/actions/runs/48014201030) 通过。PR #17 保持 Ready、未合并。
