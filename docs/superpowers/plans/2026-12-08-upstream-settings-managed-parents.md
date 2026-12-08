# WP1-B Managed Sources and Parent Settings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 真实实现 `managedSourcesBehavior` 与 `parentSettingsBehavior`，包括 `Options.managedSettings` / `--managed-settings <json>` 输入、 restrictive-only 父层过滤和 two-tier 组合语义。

**Architecture:** 新增纯 `managedSettingsComposer.ts` 和 `parentManagedSettingsFilter.ts`，由 `settings.ts` 统一调用；admin tier 适配器复用现有 remote/MDM/file/HKCU loader；SDK parent input 走现有 query environment lease，CLI input 走启动早期全局状态。

**Tech Stack:** Bun、TypeScript、Zod、Bun test、mock Anthropic、隔离临时目录、真实 dist SDK。

## Global Constraints

- 主责 spec：`docs/superpowers/specs/2026-12-08-upstream-settings-managed-parents-design.md`。
- admin 顺序固定：remote server-managed > MDM plist/HKLM > `managed-settings.json` + 按文件名排序的 drop-ins；HKCU 仅无 admin tier 时回退。
- `managedSourcesBehavior` 与 `parentSettingsBehavior` 只接受 `"first-wins"` / `"merge"`，默认 `first-wins`。
- 较低 admin tier 写 `managedSourcesBehavior` 不能改变模式；HKCU 和父层不能参与模式选择。
- 父层必须先 restrictive-only 过滤；不能关闭 admin 锁或放宽已有 shell/user 配置。
- 不实现 `policyHelper` / `policyHelpers`；不属于 WP1-C 之外的键不扩展。
- 日志只含键名、路径、规则类型或来源，不包含 secret/变量值。
- 不读取真实 HOME/凭据，不访问真实企业 MDM、远程 managed 服务端或真实账号。
- 每项改动先真实消费者红测，再最小实现；每个任务独立提交并使用 `Co-Authored-By: Kimi <noreply@anthropic.com>`。
- 最终目标矩阵：`setting:managedSourcesBehavior` 与 `setting:parentSettingsBehavior` 转 aligned，矩阵为 **99 aligned / 614 ignored**；原始 620-ID roadmap origin 不变。

---

### Task 1: Admin tier 组合器

**Files:**
- Create: `src/utils/settings/managedSettingsComposer.ts`
- Test: `tests/wp1ManagedSettingsCompose.test.ts`

**Interfaces:**
- Consumes: `SettingsJson` from `../settings/types.js`。
- Produces:
  - `export type ManagedSourceKind = 'remote' | 'mdm' | 'file'`
  - `export type ManagedTier = { source: ManagedSourceKind; settings: SettingsJson }`
  - `export function composeManagedSettings(tiers: ManagedTier[]): SettingsJson | null`
  - `export function getManagedSourcesBehavior(tiers: ManagedTier[]): 'first-wins' | 'merge'`
- 后续任务以这两个导出接入真实 loader。

- [ ] **Step 1: 写组合器失败测试**

创建 `tests/wp1ManagedSettingsCompose.test.ts`：

```ts
import { describe, expect, test } from 'bun:test'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import {
  composeManagedSettings,
  getManagedSourcesBehavior,
  type ManagedTier,
} from '../src/utils/settings/managedSettingsComposer.ts'

function tier(
  source: ManagedTier['source'],
  settings: SettingsJson,
): ManagedTier {
  return { source, settings }
}

describe('managed sources behavior selection', () => {
  test('uses first-wins by default', () => {
    expect(getManagedSourcesBehavior([])).toBe('first-wins')
  })

  test('reads merge only from the highest policy tier', () => {
    const tiers = [
      tier('remote', { model: 'remote-model' }),
      tier('mdm', { managedSourcesBehavior: 'merge' } as SettingsJson),
      tier('file', { managedSourcesBehavior: 'merge' } as SettingsJson),
    ]
    expect(getManagedSourcesBehavior(tiers)).toBe('first-wins')
  })

  test('uses the mode when carried by the highest policy tier', () => {
    const tiers = [
      tier('remote', { managedSourcesBehavior: 'merge' } as SettingsJson),
      tier('mdm', { managedSourcesBehavior: 'first-wins' } as SettingsJson),
    ]
    expect(getManagedSourcesBehavior(tiers)).toBe('merge')
  })

  test('rejects invalid mode values', () => {
    expect(() => getManagedSourcesBehavior([
      tier('remote', {
        managedSourcesBehavior: 'always-merge',
      } as unknown as SettingsJson),
    ])).toThrow('managedSourcesBehavior')
  })
})

describe('first-wins composition', () => {
  test('uses the highest policy tier as the policy body', () => {
    const result = composeManagedSettings([
      tier('remote', { model: 'remote', cleanupPeriodDays: 90 }),
      tier('mdm', { model: 'mdm', availableModels: ['mdm-model'] }),
      tier('file', { model: 'file' }),
    ])
    expect(result).toEqual({
      model: 'remote',
      cleanupPeriodDays: 90,
    })
  })

  test('merges env per variable and keeps local auth pins ahead of remote', () => {
    const result = composeManagedSettings([
      tier('remote', {
        env: { WP1_TIER: 'remote', WP1_ONLY_REMOTE: 'yes' },
        forceLoginMethod: 'claudeai',
      }),
      tier('file', {
        env: { WP1_TIER: 'file', WP1_ONLY_FILE: 'yes' },
        forceLoginOrgUUID: 'org-file',
      }),
    ])
    expect(result).toEqual({
      env: {
        WP1_TIER: 'remote',
        WP1_ONLY_REMOTE: 'yes',
        WP1_ONLY_FILE: 'yes',
      },
      forceLoginOrgUUID: 'org-file',
    })
  })

  test('falls back to HKCU settings only through the caller-provided fallback', () => {
    expect(composeManagedSettings([])).toBeNull()
  })
})

describe('merge composition', () => {
  const mergeTiers = (settings: ManagedTier[]): SettingsJson | null => {
    const highest = tier('remote', {
      managedSourcesBehavior: 'merge',
    } as SettingsJson)
    return composeManagedSettings([highest, ...settings])
  }

  test('merges scalars by highest definition and arrays by append+dedupe', () => {
    const result = mergeTiers([
      tier('mdm', {
        cleanupPeriodDays: 45,
        allowedHttpHookUrls: ['https://mdm.example/*'],
        permissions: { deny: ['Read(.claude/**)'] },
      }),
      tier('file', {
        cleanupPeriodDays: 30,
        allowedHttpHookUrls: [
          'https://file.example/*',
          'https://mdm.example/*',
        ],
        permissions: { deny: ['Read(.env)'] },
      }),
    ])
    expect(result).toEqual({
      cleanupPeriodDays: 45,
      allowedHttpHookUrls: [
        'https://file.example/*',
        'https://mdm.example/*',
      ],
      permissions: { deny: ['Read(.env)', 'Read(.claude/**)'] },
    })
  })

  test('keeps whole restriction allowlists and value-whole objects from the highest source', () => {
    const result = mergeTiers([
      tier('mdm', {
        availableModels: ['mdm-model'],
        allowedProviders: ['anthropic'],
        sandbox: {
          credentials: {
            awsPairs: [{ accessKeyIdVar: 'A', secretAccessKeyVar: 'B' }],
          },
          ripgrep: { command: '/opt/mdm/bin/rg', args: ['--hidden'] },
        },
      }),
      tier('file', {
        availableModels: ['file-model'],
        allowedProviders: ['bedrock'],
        sandbox: {
          credentials: {
            awsPairs: [{ accessKeyIdVar: 'C', secretAccessKeyVar: 'D' }],
          },
          ripgrep: { command: '/opt/file/bin/rg', args: ['--no-ignore'] },
        },
      }),
    ])
    expect(result).toMatchObject({
      availableModels: ['mdm-model'],
      allowedProviders: ['anthropic'],
      sandbox: {
        credentials: {
          awsPairs: [{ accessKeyIdVar: 'A', secretAccessKeyVar: 'B' }],
        },
        ripgrep: { command: '/opt/mdm/bin/rg', args: ['--hidden'] },
      },
    })
  })

  test('applies the strictest locks and highest-source-only helpers', () => {
    const result = mergeTiers([
      tier('mdm', {
        allowManagedHooksOnly: false,
        allowManagedPermissionRulesOnly: true,
        apiKeyHelper: '/admin/helper.sh',
        parentSettingsBehavior: 'merge',
      } as SettingsJson),
      tier('file', {
        allowManagedHooksOnly: true,
        allowManagedPermissionRulesOnly: false,
        apiKeyHelper: '/file/helper.sh',
        parentSettingsBehavior: 'first-wins',
      } as SettingsJson),
    ])
    expect(result).toMatchObject({
      allowManagedHooksOnly: true,
      allowManagedPermissionRulesOnly: true,
      apiKeyHelper: '/admin/helper.sh',
      parentSettingsBehavior: 'merge',
    })
    expect(result?.managedSourcesBehavior).toBeUndefined()
  })

  test('unions managed MCP server names and keeps the higher whole entry', () => {
    const result = mergeTiers([
      tier('mdm', {
        managedMcpServers: {
          shared: { type: 'http', url: 'https://mdm.example/mcp' },
          mdmOnly: { type: 'http', url: 'https://mdm.example/only' },
        },
      }),
      tier('file', {
        managedMcpServers: {
          shared: { type: 'http', url: 'https://file.example/mcp' },
          fileOnly: { type: 'http', url: 'https://file.example/only' },
        },
      }),
    ])
    expect(result).toMatchObject({
      managedMcpServers: {
        shared: { url: 'https://mdm.example/mcp' },
        mdmOnly: { url: 'https://mdm.example/only' },
        fileOnly: { url: 'https://file.example/only' },
      },
    })
  })

  test('drops model overrides when a higher source sets availableModels without overrides', () => {
    const result = mergeTiers([
      tier('mdm', { availableModels: ['mdm-model'] }),
      tier('file', {
        modelOverrides: { 'claude-opus-4-8': 'custom-opus' },
      }),
    ])
    expect(result?.modelOverrides).toBeUndefined()
    expect(result?.availableModels).toEqual(['mdm-model'])
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun test tests/wp1ManagedSettingsCompose.test.ts`
Expected: FAIL，`managedSettingsComposer` 不存在。

- [ ] **Step 3: 实现组合器**

创建 `src/utils/settings/managedSettingsComposer.ts`：

```ts
import { uniq } from '../array.js'
import type { SettingsJson } from './types.js'

export type ManagedSourceKind = 'remote' | 'mdm' | 'file'

export type ManagedTier = {
  source: ManagedSourceKind
  settings: SettingsJson
}

const MANAGED_MODES = ['first-wins', 'merge'] as const
export type ManagedSourcesBehavior = (typeof MANAGED_MODES)[number]

const STRICT_BOOLEAN_LOCKS = [
  'allowManagedHooksOnly',
  'allowManagedPermissionRulesOnly',
  'allowManagedMcpServersOnly',
  'allowManagedMcpServersOnly',
  'disableSkillShellExecution',
  'disableCommandPluginSources',
  'disableSideloadFlags',
  'disableClaudeAiConnectors',
  'disablePluginDirectory',
  'enforceAvailableModels',
] as const

const DISABLING_VALUES = new Set(['disable'])
const RESTRICTION_ALLOWLISTS = [
  'availableModels',
  'allowedMcpServers',
  'allowedProviders',
  'strictKnownMarketplaces',
  'allowedChannelPlugins',
] as const

const HIGHEST_SOURCE_ONLY_KEYS = [
  'apiKeyHelper',
  'awsAuthRefresh',
  'awsCredentialExport',
  'gcpAuthRefresh',
  'otelHeadersHelper',
  'proxyAuthHelper',
  'parentSettingsBehavior',
  'modelPicker',
  'permissions.defaultMode',
] as const

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function policyKeyCount(settings: SettingsJson): number {
  return Object.keys(settings).filter(
    key => key !== 'managedSourcesBehavior' &&
      key !== 'wslInheritsWindowsSettings',
  ).length
}

function definedMode(settings: SettingsJson): ManagedSourcesBehavior | undefined {
  const value = settings.managedSourcesBehavior
  if (value === undefined) return undefined
  if (!MANAGED_MODES.includes(value as ManagedSourcesBehavior)) {
    throw new Error(
      `managedSourcesBehavior must be one of ${MANAGED_MODES.join(', ')}`,
    )
  }
  return value
}

export function getManagedSourcesBehavior(
  tiers: ManagedTier[],
): ManagedSourcesBehavior {
  const highestPolicyTier = tiers.find(
    candidate => policyKeyCount(candidate.settings) > 0,
  )
  return definedMode(highestPolicyTier?.settings ?? {}) ?? 'first-wins'
}

function deletePath(settings: Record<string, unknown>, path: string): void {
  const segments = path.split('.')
  let current: Record<string, unknown> | undefined = settings
  for (const segment of segments.slice(0, -1)) {
    const next = current?.[segment]
    if (!isObject(next)) return
    current = next
  }
  delete current?.[segments.at(-1)!]
}

function getPath(settings: SettingsJson, path: string): unknown {
  let current: unknown = settings
  for (const segment of path.split('.')) {
    if (!isObject(current)) return undefined
    current = current[segment]
  }
  return current
}

function setPath(
  target: Record<string, unknown>,
  path: string,
  value: unknown,
): void {
  const segments = path.split('.')
  let current = target
  for (const segment of segments.slice(0, -1)) {
    const existing = current[segment]
    if (!isObject(existing)) current[segment] = {}
    current = current[segment] as Record<string, unknown>
  }
  current[segments.at(-1)!] = value
}

function mergeEnv(
  target: Record<string, unknown>,
  higher: SettingsJson,
  lower: SettingsJson,
): void {
  const merged = {
    ...isObject(lower.env) ? lower.env : {},
    ...isObject(higher.env) ? higher.env : {},
  }
  if (Object.keys(merged).length > 0) target.env = merged
}

function mergeManagedMcpServers(
  target: Record<string, unknown>,
  higher: SettingsJson,
  lower: SettingsJson,
): void {
  const higherServers = higher.managedMcpServers
  const lowerServers = lower.managedMcpServers
  if (!isObject(higherServers) && !isObject(lowerServers)) return
  target.managedMcpServers = {
    ...isObject(lowerServers) ? lowerServers : {},
    ...isObject(higherServers) ? higherServers : {},
  }
}

function mergeModelOverrides(
  target: Record<string, unknown>,
  tiers: ManagedTier[],
): void {
  const availableModelsIndex = tiers.findIndex(
    candidate => candidate.settings.availableModels !== undefined,
  )
  const overridesIndex = tiers.findIndex(
    candidate => candidate.settings.modelOverrides !== undefined,
  )
  if (overridesIndex === -1) return
  if (availableModelsIndex !== -1 && availableModelsIndex < overridesIndex) {
    return
  }
  target.modelOverrides = tiers[overridesIndex]!.settings.modelOverrides
}

function mergeHighestSourceOnlyKeys(
  target: Record<string, unknown>,
  highest: SettingsJson,
): void {
  for (const path of HIGHEST_SOURCE_ONLY_KEYS) {
    const value = getPath(highest, path)
    if (value !== undefined) setPath(target, path, value)
  }
}

function mergeRestrictions(
  target: Record<string, unknown>,
  tiers: ManagedTier[],
): void {
  for (const key of STRICT_BOOLEAN_LOCKS) {
    const strictValue = tiers.some(
      candidate => candidate.settings[key as keyof SettingsJson] === true,
    )
    if (strictValue) target[key] = true
  }
  for (const key of RESTRICTION_ALLOWLISTS) {
    const highest = tiers.find(
      candidate => candidate.settings[key as keyof SettingsJson] !== undefined,
    )
    const value = highest?.settings[key as keyof SettingsJson]
    if (value !== undefined) target[key] = value
  }
  for (const path of ['sandbox.credentials.awsPairs', 'sandbox.ripgrep']) {
    const highest = tiers.find(
      candidate => getPath(candidate.settings, path) !== undefined,
    )
    const value = highest === undefined ? undefined : getPath(highest.settings, path)
    if (value !== undefined) setPath(target, path, value)
  }
  const permissionsTiers = tiers
    .map(candidate => candidate.settings.permissions)
    .filter(isObject)
  if (permissionsTiers.length > 0) {
    const permissions: Record<string, unknown> = {}
    for (const key of ['allow', 'ask', 'deny', 'additionalDirectories']) {
      const values = permissionsTiers
        .map(entry => entry[key])
        .filter(Array.isArray)
        .flat()
      if (values.length > 0) permissions[key] = uniq(values as string[])
    }
    const disableBypass = permissionsTiers.find(
      entry => entry.disableBypassPermissionsMode === 'disable',
    )?.disableBypassPermissionsMode
    if (disableBypass !== undefined) {
      permissions.disableBypassPermissionsMode = disableBypass
    }
    if (Object.keys(permissions).length > 0) target.permissions = permissions
  }
}

function deepMergeHigherWins(
  base: Record<string, unknown>,
  override: SettingsJson,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(override)) {
    const existing = merged[key]
    if (Array.isArray(existing) && Array.isArray(value)) {
      merged[key] = uniq([...existing, ...value])
    } else if (isObject(existing) && isObject(value)) {
      merged[key] = deepMergeHigherWins(existing, value as SettingsJson)
    } else {
      merged[key] = value
    }
  }
  return merged
}

export function composeManagedSettings(
  tiers: ManagedTier[],
): SettingsJson | null {
  const policyTiers = tiers.filter(
    candidate => policyKeyCount(candidate.settings) > 0,
  )
  if (policyTiers.length === 0) return null
  const mode = getManagedSourcesBehavior(policyTiers)
  const highest = policyTiers[0]!

  if (mode === 'first-wins') {
    const body: Record<string, unknown> = { ...highest.settings }
    delete body.managedSourcesBehavior
    const lowerTiers = policyTiers.slice(1)
    const lowerEnv = lowerTiers.reduce<Record<string, unknown>>(
      (merged, candidate) => ({
        ...isObject(candidate.settings.env) ? candidate.settings.env : {},
        ...merged,
      }),
      {},
    )
    if (isObject(body.env)) {
      body.env = { ...lowerEnv, ...body.env }
    } else if (Object.keys(lowerEnv).length > 0) {
      body.env = lowerEnv
    }

    if (highest.source === 'remote') {
      const localAuthTier = lowerTiers.find(candidate =>
        candidate.settings.forceLoginOrgUUID !== undefined ||
        candidate.settings.forceLoginMethod === 'claudeai' ||
        candidate.settings.forceLoginMethod === 'console',
      )
      if (localAuthTier) {
        if (localAuthTier.settings.forceLoginOrgUUID !== undefined) {
          body.forceLoginOrgUUID = localAuthTier.settings.forceLoginOrgUUID
        }
        if (
          localAuthTier.settings.forceLoginMethod === 'claudeai' ||
          localAuthTier.settings.forceLoginMethod === 'console'
        ) {
          body.forceLoginMethod = localAuthTier.settings.forceLoginMethod
        }
      }
    }
    return body as SettingsJson
  }

  const merged: Record<string, unknown> = {}
  const lowerToHigher = [...policyTiers].reverse()
  for (const candidate of lowerToHigher) {
    const body: Record<string, unknown> = { ...candidate.settings }
    delete body.managedSourcesBehavior
    Object.assign(merged, body)
  }
  mergeEnv(merged, highest.settings, {
    env: lowerToHigher.slice(0, -1).reduce<Record<string, unknown>>(
      (all, candidate) => ({
        ...isObject(candidate.settings.env) ? candidate.settings.env : {},
        ...all,
      }),
      {},
    ),
  } as SettingsJson)
  mergeManagedMcpServers(
    merged,
    highest.settings,
    lowerToHigher.slice(0, -1).reduce<SettingsJson>(
      (all, candidate) => ({
        managedMcpServers: {
          ...isObject(all.managedMcpServers) ? all.managedMcpServers : {},
          ...isObject(candidate.settings.managedMcpServers)
            ? candidate.settings.managedMcpServers
            : {},
        },
      }),
      {},
    ),
  )
  mergeRestrictions(merged, policyTiers)
  mergeHighestSourceOnlyKeys(merged, highest.settings)
  mergeModelOverrides(merged, policyTiers)

  if (highest.source === 'remote') {
    const localTier = lowerToHigher.find(candidate =>
      candidate.settings.forceLoginOrgUUID !== undefined ||
      candidate.settings.forceLoginMethod === 'claudeai' ||
      candidate.settings.forceLoginMethod === 'console',
    )
    if (localTier) {
      if (localTier.settings.forceLoginOrgUUID !== undefined) {
        merged.forceLoginOrgUUID = localTier.settings.forceLoginOrgUUID
      }
      if (
        localTier.settings.forceLoginMethod === 'claudeai' ||
        localTier.settings.forceLoginMethod === 'console'
      ) {
        merged.forceLoginMethod = localTier.settings.forceLoginMethod
      }
    }
  }

  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined) delete merged[key]
  }
  return merged as SettingsJson
}

export function removeManagedComposerKeys(
  settings: SettingsJson,
): SettingsJson {
  const copy: Record<string, unknown> = { ...settings }
  delete copy.managedSourcesBehavior
  deletePath(copy, 'parentSettingsBehavior')
  void Object.keys(copy)
  return copy as SettingsJson
}
```

注意：`uniq` 的实际导出来自 `src/utils/array.ts`；若签名不同，实现前先 Read 该文件并使用现有 helper，不新增重复实现。`deletePath` 中 `current?.[segment]` 的赋值处必须通过 typecheck；如 TS 收窄不足，改为局部 `const next = current?.[segment]; if (!isObject(next)) return; current = next`。

- [ ] **Step 4: 观察 GREEN**

Run: `bun test tests/wp1ManagedSettingsCompose.test.ts`
Expected: PASS、0 fail。

Run: `bun run typecheck`
Expected: exit 0。

- [ ] **Step 5: 提交**

```bash
git add src/utils/settings/managedSettingsComposer.ts tests/wp1ManagedSettingsCompose.test.ts
git commit -m "Compose managed settings tiers" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

**Task 1 评审补充（用户已批准）**

独立评审要求以下修正；实现与测试以实际代码为准，本节的代码片段是初始版本，不再作为逐字规格：

- 模式选择与 policy body winner 分离：模式取最高携带 behavior key 或 policy key 的 tier；body winner 只取真正 policy key，仅携带 behavior key 的 tier 不提供策略体，无 policy tier 时返回 `null` 交回 HKCU 回退。
- `env` 在两种模式下都按变量跨 admin tier 合并，高 tier 逐变量获胜。
- 本机登录 pin 逐键选择：`forceLoginOrgUUID` 与 claudeai/console 的 `forceLoginMethod` 分别取最高定义的本机 tier，可来自不同 tier；remote winner 时本机 pin 优先。
- highest-source-only 键在最高 policy tier 未定义时也必须抑制低 tier 值；普通对象整体取最高定义来源，不再递归合并无关字段。
- 锁处理加入 `strictPluginOnlyCustomization`（任一来源 `true` 最严格）与 `permissions.disableAutoMode`。
- gateway auth 补充：`forceLoginGatewayUrl`、`gatewayInternalNetworks` 与 `forceLoginMethod:"gateway"` 绝不从 server-managed 读取；只由本机 admin 来源中最高携带 policy key 的 tier 提供。证据见冻结 `inventory.json` 的 `setting:managedSourcesBehavior` precedence 段。
- 组合结果 clone-on-write，不别名调用方 settings；清理重复/死代码。
- 回归测试覆盖上述每一项；`sandbox.ripgrep` 测试使用真实 `{ command, args }` 形状并通过 `SandboxSettingsSchema` 校验。

### Task 2: 父层 restrictive-only 过滤器

**Files:**
- Create: `src/utils/settings/parentManagedSettingsFilter.ts`
- Test: `tests/wp1ParentManagedSettings.test.ts`

**Interfaces:**
- Consumes: `SettingsJson`。
- Produces: `export function filterParentManagedSettings(parent: SettingsJson, admin: SettingsJson | null): SettingsJson`。
- 返回值只包含限制性字段；空对象表示父层没有任何可应用内容。

- [ ] **Step 1: 写过滤器失败测试**

创建 `tests/wp1ParentManagedSettings.test.ts`：

```ts
import { describe, expect, test } from 'bun:test'
import type { SettingsJson } from '../src/utils/settings/types.ts'
import { filterParentManagedSettings } from '../src/utils/settings/parentManagedSettingsFilter.ts'

describe('restrictive-only parent settings', () => {
  test('keeps deny and ask rules but drops exclamation removal rules', () => {
    const result = filterParentManagedSettings({
      permissions: {
        deny: ['Read(.env)', '!Read(.env.private)'],
        ask: ['Write(/tmp/**)'],
        allow: ['Read(/project/**)'],
      },
    }, null)
    expect(result).toEqual({
      permissions: {
        deny: ['Read(.env)'],
        ask: ['Write(/tmp/**)'],
      },
    })
  })

  test('keeps allow rules only when the admin has no corresponding lock', () => {
    const result = filterParentManagedSettings({
      permissions: {
        allow: ['Read(/project/**)'],
        additionalDirectories: ['/trusted'],
        disableBypassPermissionsMode: 'disable',
      },
    }, null)
    expect(result).toEqual({
      permissions: {
        allow: ['Read(/project/**)'],
        additionalDirectories: ['/trusted'],
        disableBypassPermissionsMode: 'disable',
      },
    })

    const locked = filterParentManagedSettings({
      permissions: {
        allow: ['Read(/project/**)'],
        additionalDirectories: ['/trusted'],
      },
    }, { allowManagedPermissionRulesOnly: true })
    expect(locked.permissions).toBeUndefined()
  })

  test('keeps restrictive sandbox state and drops permissive values under admin locks', () => {
    const result = filterParentManagedSettings({
      sandbox: {
        network: {
          deniedDomains: ['danger.example'],
          allowedDomains: ['api.example'],
        },
        filesystem: {
          denyRead: ['/secret'],
          denyWrite: ['/system'],
          allowRead: ['/project'],
        },
        credentials: {
          envVars: [{ name: 'AWS_SECRET_ACCESS_KEY', mode: 'deny' }],
          files: [{ path: '/creds.json', mode: 'deny' }],
          sigv4: { streaming: 'deny' },
        },
      },
    }, { sandbox: { filesystem: { allowManagedReadPathsOnly: true } } })
    expect(result).toMatchObject({
      sandbox: {
        network: { deniedDomains: ['danger.example'] },
        filesystem: { denyRead: ['/secret'], denyWrite: ['/system'] },
        credentials: {
          envVars: [{ name: 'AWS_SECRET_ACCESS_KEY', mode: 'deny' }],
          files: [{ path: '/creds.json', mode: 'deny' }],
          sigv4: { streaming: 'deny' },
        },
      },
    })
    expect(result.sandbox?.network?.allowedDomains).toBeUndefined()
    expect(result.sandbox?.filesystem?.allowRead).toBeUndefined()
  })

  test('keeps denial lists and restrictive allowlists only when admin does not define them', () => {
    const parent = {
      deniedModels: ['bad-model'],
      deniedMcpServers: [{ name: 'bad-server' }],
      blockedMarketplaces: ['bad-market'],
      availableModels: ['safe-model'],
      allowedMcpServers: [{ name: 'safe-server' }],
    } as unknown as SettingsJson
    expect(filterParentManagedSettings(parent, null)).toEqual(parent)

    const adminDefined = filterParentManagedSettings(parent, {
      availableModels: ['admin-model'],
      allowedMcpServers: [{ name: 'admin-server' }],
    })
    expect(adminDefined.availableModels).toBeUndefined()
    expect(adminDefined.allowedMcpServers).toBeUndefined()
    expect(adminDefined.deniedModels).toEqual(['bad-model'])
  })

  test('drops ordinary env, model settings, and parent behavior keys', () => {
    const result = filterParentManagedSettings({
      env: { WP1_PARENT: 'must-not-leak' },
      model: 'parent-model',
      fallbackModel: 'parent-fallback',
      managedSourcesBehavior: 'merge',
      parentSettingsBehavior: 'merge',
    } as SettingsJson, null)
    expect(result).toEqual({})
  })

  test('keeps restrictive switches and login pin only when admin is absent', () => {
    const parent = {
      allowManagedHooksOnly: true,
      allowManagedPermissionRulesOnly: true,
      allowManagedMcpServersOnly: true,
      disableSkillShellExecution: true,
      strictPluginOnlyCustomization: ['hooks'],
      forceLoginOrgUUID: 'org-parent',
    } as SettingsJson
    expect(filterParentManagedSettings(parent, null)).toEqual(parent)

    const adminOwnsLogin = filterParentManagedSettings(parent, {
      forceLoginOrgUUID: 'org-admin',
    })
    expect(adminOwnsLogin.forceLoginOrgUUID).toBeUndefined()
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun test tests/wp1ParentManagedSettings.test.ts`
Expected: FAIL，`parentManagedSettingsFilter` 不存在。

- [ ] **Step 3: 实现 restrictive-only 过滤**

创建 `src/utils/settings/parentManagedSettingsFilter.ts`：

```ts
import { uniq } from '../array.js'
import type { SettingsJson } from './types.js'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRemovalRule(rule: string): boolean {
  return typeof rule === 'string' && rule.startsWith('!')
}

function definedAdminValue(admin: SettingsJson | null, key: string): unknown {
  return admin?.[key as keyof SettingsJson]
}

function definedAdminPath(admin: SettingsJson | null, path: string): unknown {
  let current: unknown = admin
  for (const segment of path.split('.')) {
    if (!isObject(current)) return undefined
    current = current[segment]
  }
  return current
}

function filterPermissions(
  parent: SettingsJson,
  admin: SettingsJson | null,
): Record<string, unknown> | undefined {
  const input = parent.permissions
  if (!isObject(input)) return undefined
  const output: Record<string, unknown> = {}

  for (const key of ['deny', 'ask'] as const) {
    const rules = input[key]
    if (Array.isArray(rules)) {
      const kept = rules.filter(rule => !isRemovalRule(rule as string))
      if (kept.length > 0) output[key] = kept
    }
  }

  if (input.disableBypassPermissionsMode === 'disable') {
    output.disableBypassPermissionsMode = 'disable'
  }
  if (input.disableAutoMode === 'disable') {
    output.disableAutoMode = 'disable'
  }
  if (input.blockReadsOutsideWorkingDirectories === true) {
    output.blockReadsOutsideWorkingDirectories = true
  }

  const adminAllowsManagedOnly =
    definedAdminPath(admin, 'permissions.allowManagedPermissionRulesOnly') === true
  if (!adminAllowsManagedOnly) {
    if (Array.isArray(input.allow) && input.allow.length > 0) {
      output.allow = input.allow
    }
    if (Array.isArray(input.additionalDirectories)) {
      output.additionalDirectories = input.additionalDirectories
    }
  }

  return Object.keys(output).length > 0 ? output : undefined
}

function filterSandbox(
  parent: SettingsJson,
  admin: SettingsJson | null,
): Record<string, unknown> | undefined {
  const input = parent.sandbox
  if (!isObject(input)) return undefined
  const output: Record<string, unknown> = {}

  const network = isObject(input.network) ? input.network : {}
  const networkOutput: Record<string, unknown> = {}
  if (Array.isArray(network.deniedDomains) && network.deniedDomains.length > 0) {
    networkOutput.deniedDomains = network.deniedDomains
  }
  if (
    definedAdminPath(admin, 'sandbox.network.allowManagedDomainsOnly') !== true &&
    Array.isArray(network.allowedDomains)
  ) {
    networkOutput.allowedDomains = network.allowedDomains
  }
  if (Object.keys(networkOutput).length > 0) output.network = networkOutput

  const filesystem = isObject(input.filesystem) ? input.filesystem : {}
  const filesystemOutput: Record<string, unknown> = {}
  for (const key of ['denyRead', 'denyWrite'] as const) {
    if (Array.isArray(filesystem[key]) && filesystem[key].length > 0) {
      filesystemOutput[key] = filesystem[key]
    }
  }
  if (
    definedAdminPath(admin, 'sandbox.filesystem.allowManagedReadPathsOnly') !== true &&
    Array.isArray(filesystem.allowRead)
  ) {
    filesystemOutput.allowRead = filesystem.allowRead
  }
  if (Object.keys(filesystemOutput).length > 0) output.filesystem = filesystemOutput

  const credentials = isObject(input.credentials) ? input.credentials : {}
  const credentialsOutput: Record<string, unknown> = {}
  if (Array.isArray(credentials.envVars)) {
    const denied = credentials.envVars.filter(
      entry => isObject(entry) && entry.mode === 'deny',
    )
    if (denied.length > 0) credentialsOutput.envVars = denied
  }
  if (Array.isArray(credentials.files)) {
    const denied = credentials.files.filter(
      entry => isObject(entry) && (entry.mode === 'deny' || entry.mode === 'mask'),
    )
    if (denied.length > 0) credentialsOutput.files = denied
  }
  if (isObject(credentials.sigv4)) {
    const denied = Object.fromEntries(
      Object.entries(credentials.sigv4).filter(
        ([, mode]) => mode === 'deny',
      ),
    )
    if (Object.keys(denied).length > 0) credentialsOutput.sigv4 = denied
  }
  if (Object.keys(credentialsOutput).length > 0) {
    output.credentials = credentialsOutput
  }

  return Object.keys(output).length > 0 ? output : undefined
}

export function filterParentManagedSettings(
  parent: SettingsJson,
  admin: SettingsJson | null,
): SettingsJson {
  const output: Record<string, unknown> = {}

  for (const key of [
    'allowManagedHooksOnly',
    'allowManagedPermissionRulesOnly',
    'allowManagedMcpServersOnly',
    'disableSkillShellExecution',
    'disableCommandPluginSources',
    'disableSideloadFlags',
    'disableClaudeAiConnectors',
    'disablePluginDirectory',
    'enforceAvailableModels',
    'strictPluginOnlyCustomization',
  ] as const) {
    const value = parent[key as keyof SettingsJson]
    if (value !== undefined && value !== false) output[key] = value
  }

  if (Array.isArray(parent.deniedModels) && parent.deniedModels.length > 0) {
    output.deniedModels = parent.deniedModels
  }
  if (
    Array.isArray(parent.deniedMcpServers) &&
    parent.deniedMcpServers.length > 0
  ) {
    output.deniedMcpServers = parent.deniedMcpServers
  }
  if (
    Array.isArray(parent.blockedMarketplaces) &&
    parent.blockedMarketplaces.length > 0
  ) {
    output.blockedMarketplaces = parent.blockedMarketplaces
  }

  for (const key of RESTRICTIVE_ALLOWLIST_KEYS) {
    if (definedAdminValue(admin, key) !== undefined) continue
    const value = parent[key as keyof SettingsJson]
    if (value !== undefined && (!Array.isArray(value) || value.length > 0)) {
      output[key] = value
    }
  }

  if (admin?.forceLoginOrgUUID === undefined && parent.forceLoginOrgUUID) {
    output.forceLoginOrgUUID = parent.forceLoginOrgUUID
  }

  const permissions = filterPermissions(parent, admin)
  if (permissions) output.permissions = permissions
  const sandbox = filterSandbox(parent, admin)
  if (sandbox) output.sandbox = sandbox

  return output as SettingsJson
}

const RESTRICTIVE_ALLOWLIST_KEYS = [
  'availableModels',
  'allowedMcpServers',
  'allowedProviders',
  'strictKnownMarketplaces',
  'allowedChannelPlugins',
] as const

export const PARENT_FILTER_ALLOWLIST_KEYS = uniq(RESTRICTIVE_ALLOWLIST_KEYS)
```

注意：`uniq` 若导出签名或路径不同，先 Read `src/utils/array.ts` 再适配；不要在测试或生产代码里复制 set-uniq helper。若 `allowedMcpServers` schema 使用 branded object，测试中的 plain object 断言以结构等价为准，不改成宽松 `any`。

- [ ] **Step 4: 观察 GREEN**

Run: `bun test tests/wp1ParentManagedSettings.test.ts`
Expected: PASS、0 fail。

Run: `bun run typecheck`
Expected: exit 0。

- [ ] **Step 5: 提交**

```bash
git add src/utils/settings/parentManagedSettingsFilter.ts tests/wp1ParentManagedSettings.test.ts
git commit -m "Filter parent managed settings to restrictions" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 3: 接入 settings schema 与 policy 读取入口

**Files:**
- Modify: `src/utils/settings/types.ts`
- Modify: `src/utils/settings/settings.ts:331-404`
- Modify: `src/utils/settings/settings.ts:681-775`
- Create: `src/utils/settings/managedSettingsRuntime.ts`
- Test: `tests/wp1ManagedParentLifecycle.test.ts`

**Interfaces:**
- Consumes: `composeManagedSettings`、`filterParentManagedSettings`。
- Produces:
  - `export function getParentManagedSettings(): SettingsJson | undefined`
  - `export function setParentManagedSettings(settings: SettingsJson | undefined): void`
  - `export function composePolicySettings(): { settings: SettingsJson | null; errors: ValidationError[] }`
- `getSettingsForSource('policySettings')` 与 `loadSettingsFromDisk()` 都只调用 `composePolicySettings()`。

- [ ] **Step 1: 写 schema、HKCU 回退和失败生命周期测试**

创建 `tests/wp1ManagedParentLifecycle.test.ts`：

```ts
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type SourceSettings = Record<string, unknown> | null
let remoteSettings: SourceSettings
let mdmSettings: SourceSettings
let hkcuSettings: SourceSettings
let parentSettings: SourceSettings

mock.module('../../src/services/remoteManagedSettings/syncCacheState.ts', () => ({
  getRemoteManagedSettingsSyncFromCache: () => remoteSettings,
}))
mock.module('../../src/utils/settings/mdm/settings.ts', () => ({
  getMdmSettings: () => ({ settings: mdmSettings ?? {}, errors: [] }),
  getHkcuSettings: () => ({ settings: hkcuSettings ?? {}, errors: [] }),
}))

const settingsModule = await import('../../src/utils/settings/settings.ts')
const { SettingsSchema } = await import('../../src/utils/settings/types.ts')

let root: string | undefined

beforeEach(() => {
  remoteSettings = null
  mdmSettings = null
  hkcuSettings = null
  parentSettings = null
  settingsModule.setParentManagedSettings(undefined)
  settingsModule.resetSettingsCache()
})

afterEach(() => {
  settingsModule.setParentManagedSettings(undefined)
  settingsModule.resetSettingsCache()
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

function useManagedRoot(): string {
  root = mkdtempSync(join(tmpdir(), 'wp1-managed-'))
  process.env.CLAUDE_CODE_MANAGED_SETTINGS_PATH = join(
    root,
    'managed-settings.json',
  )
  mkdirSync(root, { recursive: true })
  return root
})

describe('managed settings schema', () => {
  test('accepts both behavior enums', () => {
    expect(SettingsSchema().safeParse({
      managedSourcesBehavior: 'merge',
      parentSettingsBehavior: 'first-wins',
    }).success).toBe(true)
  })

  test.each(['highest', '', 1, true])('rejects invalid behavior %s', value => {
    expect(SettingsSchema().safeParse({
      managedSourcesBehavior: value,
    }).success).toBe(false)
  })
})

describe('admin tier composition through settings consumers', () => {
  test('uses the highest policy tier under first-wins', () => {
    remoteSettings = { model: 'remote', cleanupPeriodDays: 90 }
    mdmSettings = { model: 'mdm' }
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      model: 'remote',
      cleanupPeriodDays: 90,
    })
  })

  test('merges all admin tiers when the highest source requests merge', () => {
    remoteSettings = {
      managedSourcesBehavior: 'merge',
      cleanupPeriodDays: 90,
    }
    mdmSettings = {
      cleanupPeriodDays: 30,
      allowedHttpHookUrls: ['https://mdm.example/*'],
    }
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      cleanupPeriodDays: 90,
      allowedHttpHookUrls: ['https://mdm.example/*'],
    })
  })

  test('lets a lower source carry behavior without changing the mode', () => {
    mdmSettings = { managedSourcesBehavior: 'merge', model: 'mdm' }
    remoteSettings = { model: 'remote' }
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      model: 'remote',
    })
    expect(
      settingsModule.getSettingsForSource('policySettings')?.managedSourcesBehavior,
    ).toBeUndefined()
  })

  test('uses managed file drop-ins after the base file', () => {
    const managedRoot = useManagedRoot()
    writeFileSync(join(managedRoot, 'managed-settings.json'), JSON.stringify({
      cleanupPeriodDays: 30,
      allowedHttpHookUrls: ['https://base.example/*'],
      managedSourcesBehavior: 'merge',
    }))
    const dropInDir = join(managedRoot, 'managed-settings.d')
    mkdirSync(dropInDir)
    writeFileSync(join(dropInDir, '10-security.json'), JSON.stringify({
      allowManagedHooksOnly: true,
    }))
    writeFileSync(join(dropInDir, '05-urls.json'), JSON.stringify({
      allowedHttpHookUrls: ['https://dropin.example/*'],
    }))
    settingsModule.resetSettingsCache()
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      cleanupPeriodDays: 30,
      allowManagedHooksOnly: true,
      allowedHttpHookUrls: [
        'https://base.example/*',
        'https://dropin.example/*',
      ],
    })
  })

  test('falls back to HKCU when no admin tier exists', () => {
    hkcuSettings = { model: 'hkcu', cleanupPeriodDays: 15 }
    expect(settingsModule.getSettingsForSource('policySettings')).toMatchObject({
      model: 'hkcu',
      cleanupPeriodDays: 15,
    })
  })
})

describe('parent managed settings through the policy pipeline', () => {
  test('applies restrictive parent as the sole tier when no admin exists', () => {
    parentSettings = {
      permissions: { deny: ['Read(.env)'], allow: ['Read(/project/**)'] },
      env: { WP1_PARENT: 'secret' },
    }
    settingsModule.setParentManagedSettings(parentSettings as never)
    const result = settingsModule.getSettingsForSource('policySettings')
    expect(result).toEqual({
      permissions: { deny: ['Read(.env)'], allow: ['Read(/project/**)'] },
    })
  })

  test('drops parent settings under admin first-wins', () => {
    remoteSettings = { model: 'remote' }
    settingsModule.setParentManagedSettings({
      permissions: { deny: ['Read(.env)'] },
    } as never)
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      model: 'remote',
    })
  })

  test('merges restrictive parent below admin merge without admin lock bypass', () => {
    remoteSettings = {
      managedSourcesBehavior: 'merge',
      allowManagedPermissionRulesOnly: true,
    }
    settingsModule.setParentManagedSettings({
      permissions: {
        deny: ['Read(.parent)'],
        allow: ['Read(/parent/**)'],
        additionalDirectories: ['/parent'],
      },
    } as never)
    expect(settingsModule.getSettingsForSource('policySettings')).toEqual({
      allowManagedPermissionRulesOnly: true,
      permissions: { deny: ['Read(.parent)'] },
    })
  })
})
```

注意：若 `CLAUDE_CODE_MANAGED_SETTINGS_PATH` 不是现有 loader 读取的 env，先 Read `src/utils/settings/managedPath.ts` 和 `getManagedFilePath()` 的实际注入机制；测试必须使用仓库现有隔离路径机制，不得通过 mock loader 掩盖 file/drop-in 行为。必要时在本任务先新增测试专用 path override 生产接口，并让既有 managed path 测试覆盖它。

- [ ] **Step 2: 观察 RED**

Run: `bun test tests/wp1ManagedParentLifecycle.test.ts`
Expected: FAIL，`setParentManagedSettings` 不存在，schema 缺两个 behavior 字段。

- [ ] **Step 3: 添加 schema 字段与 runtime adapter**

在 `src/utils/settings/types.ts` 的 `SettingsSchema` 对象中，靠近 `forceLoginOrgUUID` / managed-only 键的位置添加：

```ts
managedSourcesBehavior: z
  .enum(['first-wins', 'merge'])
  .optional()
  .describe(
    'Compose every managed source you deploy instead of using the highest-priority one alone. Lower managed sources cannot opt themselves into merge.',
  ),
parentSettingsBehavior: z
  .enum(['first-wins', 'merge'])
  .optional()
  .describe(
    'Apply or drop restrictions an SDK or IDE host passes when admin-deployed managed settings are also present. Parent settings are always restrictive-only filtered.',
  ),
```

创建 `src/utils/settings/managedSettingsRuntime.ts`：

```ts
import { getRemoteManagedSettingsSyncFromCache } from '../../services/remoteManagedSettings/syncCacheState.js'
import { getHkcuSettings, getMdmSettings } from './mdm/settings.js'
import {
  composeManagedSettings,
  type ManagedTier,
} from './managedSettingsComposer.js'
import { filterParentManagedSettings } from './parentManagedSettingsFilter.js'
import { SettingsSchema } from './types.js'
import type { SettingsJson } from './types.js'

let parentManagedSettings: SettingsJson | undefined

export function getParentManagedSettings(): SettingsJson | undefined {
  return parentManagedSettings
}

export function setParentManagedSettings(
  settings: SettingsJson | undefined,
): void {
  if (settings === undefined) {
    parentManagedSettings = undefined
    return
  }
  const parsed = SettingsSchema().safeParse(settings)
  if (!parsed.success) {
    throw new Error('Invalid parent managed settings JSON object')
  }
  parentManagedSettings = parsed.data
}

export function composePolicySettings(): {
  settings: SettingsJson | null
  errors: string[]
} {
  const remote = getRemoteManagedSettingsSyncFromCache()
  const mdm = getMdmSettings().settings
  const file = getFileManagedSettings()
  const tiers: ManagedTier[] = []
  if (remote && Object.keys(remote).length > 0) {
    tiers.push({ source: 'remote', settings: remote })
  }
  if (Object.keys(mdm).length > 0) {
    tiers.push({ source: 'mdm', settings: mdm })
  }
  if (file.settings && Object.keys(file.settings).length > 0) {
    tiers.push({ source: 'file', settings: file.settings })
  }

  const composedAdmin = composeManagedSettings(tiers)
  if (composedAdmin === null) {
    const hkcu = getHkcuSettings().settings
    const fallback = Object.keys(hkcu).length > 0 ? hkcu : null
    const parent = parentManagedSettings
    if (fallback === null && parent === undefined) {
      return { settings: null, errors: [] }
    }
    if (fallback === null) {
      return {
        settings: filterParentManagedSettings(parent!, null),
        errors: [],
      }
    }
    return { settings: fallback, errors: [] }
  }

  if (parentManagedSettings === undefined) {
    return { settings: composedAdmin, errors: [] }
  }

  const mode = composedAdmin.parentSettingsBehavior ?? 'first-wins'
  if (mode === 'first-wins') {
    return { settings: composedAdmin, errors: [] }
  }
  const parent = filterParentManagedSettings(parentManagedSettings, composedAdmin)
  if (Object.keys(parent).length === 0) {
    return { settings: composedAdmin, errors: [] }
  }
  return {
    settings: {
      ...parent,
      ...composedAdmin,
    },
    errors: [],
  }
}

function getFileManagedSettings(): {
  settings: SettingsJson | null
  errors: string[]
} {
  // Implemented in settings.ts because the file loader and drop-in paths live
  // there. The function is injected to keep this module free of cycles.
  if (!fileManagedSettingsLoader) {
    throw new Error('Managed file loader is not initialized')
  }
  return fileManagedSettingsLoader()
}

let fileManagedSettingsLoader:
  | (() => { settings: SettingsJson | null; errors: string[] })
  | undefined

export function setFileManagedSettingsLoader(
  loader: () => { settings: SettingsJson | null; errors: string[] },
): void {
  fileManagedSettingsLoader = loader
}
```

在 `src/utils/settings/settings.ts` 中：

1. 文件顶部（现有 managed loader 定义之后）注册 loader：

```ts
import {
  composePolicySettings,
  getParentManagedSettings,
  setParentManagedSettings,
  setFileManagedSettingsLoader,
} from './managedSettingsRuntime.js'

setFileManagedSettingsLoader(() => {
  const { settings, errors } = loadManagedFileSettings()
  return { settings, errors: errors.map(error => error.message) }
})

export {
  getParentManagedSettings,
  setParentManagedSettings,
}
```

2. `getSettingsForSource('policySettings')` 的现有 remote/MDM/file/HKCU 分支整体替换为：

```ts
if (source === 'policySettings') {
  const { settings: composed, errors: compositionErrors } = composePolicySettings()
  if (composed && Object.keys(composed).length > 0) return composed
  void compositionErrors
  return null
}
```

保留外层缓存逻辑不变。组合错误后续以 Task 6 的诊断字段接线；本任务不静默吞掉 throw。

3. `loadSettingsFromDisk()` 的 `if (source === 'policySettings') { ... continue }` 分支整体替换为：

```ts
if (source === 'policySettings') {
  const { settings: composed, errors: compositionErrors } = composePolicySettings()
  if (composed && Object.keys(composed).length > 0) {
    mergedSettings = mergeWith(
      mergedSettings,
      composed,
      settingsMergeCustomizer,
    )
  }
  for (const message of compositionErrors) {
    const errorKey = `managed-settings-composition:${message}`
    if (!seenErrors.has(errorKey)) {
      seenErrors.add(errorKey)
      allErrors.push({
        file: 'managed settings',
        path: '',
        message,
        severity: 'warning',
      } as never)
    }
  }
  continue
}
```

如 `ValidationError` 的必填字段与此不完全一致，先 Read `src/utils/settings/validation.ts` 并使用实际构造；不得使用 `any`。

- [ ] **Step 4: 观察 GREEN**

Run: `bun test tests/wp1ManagedParentLifecycle.test.ts tests/wp1ManagedSettingsCompose.test.ts tests/wp1ParentManagedSettings.test.ts`
Expected: 全部 PASS、0 fail。

Run: `bun test tests/settingsManagedHookCompatibility.test.ts tests/b4IntegrationSettings.test.ts`
Expected: PASS、0 fail。

Run: `bun run typecheck`
Expected: exit 0。

- [ ] **Step 5: 提交**

```bash
git add src/utils/settings/types.ts src/utils/settings/settings.ts src/utils/settings/managedSettingsRuntime.ts tests/wp1ManagedParentLifecycle.test.ts
git commit -m "Wire managed source composition into settings" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 4: CLI `--managed-settings <json>` 输入

**Files:**
- Modify: `src/main.tsx:704-804`
- Test: `tests/wp1ManagedParentCli.test.ts`

**Interfaces:**
- Consumes: `setParentManagedSettings()`。
- Produces: CLI 启动早期接受 `--managed-settings <json>`；非法 JSON、数组、标量或 schema 非法对象以 exit 1 结束，不进入 init。

- [ ] **Step 1: 写 CLI parser 失败测试**

创建 `tests/wp1ManagedParentCli.test.ts`：

```ts
import { afterEach, describe, expect, mock, test } from 'bun:test'

const exitMock = mock((_code: number) => {
  throw new Error(`process.exit(${_code})`)
})
const stderrWrites: string[] = []
mock.module('../src/utils/log.ts', () => ({
  logError: (error: unknown) => {
    stderrWrites.push(String(error))
  },
}))

const { parseParentManagedSettingsFlag } = await import(
  '../src/mainManagedSettings.ts'
)
const { setParentManagedSettings, getParentManagedSettings } = await import(
  '../src/utils/settings/managedSettingsRuntime.ts'
)

afterEach(() => {
  setParentManagedSettings(undefined)
  stderrWrites.length = 0
  exitMock.mockClear()
})

describe('--managed-settings JSON parsing', () => {
  test('accepts a JSON object and stores it as parent state', () => {
    parseParentManagedSettingsFlag(
      '{"permissions":{"deny":["Read(.env)"]}}',
      exitMock as never,
    )
    expect(getParentManagedSettings()).toEqual({
      permissions: { deny: ['Read(.env)'] },
    })
  })

  test.each([
    'not-json',
    '[]',
    'null',
    '42',
    '{"managedSourcesBehavior":"highest"}',
  ])('rejects invalid input %s', input => {
    expect(() => parseParentManagedSettingsFlag(input, exitMock as never))
      .toThrow('process.exit(1)')
    expect(getParentManagedSettings()).toBeUndefined()
    expect(stderrWrites.join('\n')).toContain('managed-settings')
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun test tests/wp1ManagedParentCli.test.ts`
Expected: FAIL，`mainManagedSettings` 不存在。

- [ ] **Step 3: 实现独立 parser 并接入 main**

创建 `src/mainManagedSettings.ts`：

```ts
import { safeParseJSON } from './utils/json.js'
import { errorMessage } from './utils/errors.js'
import { setParentManagedSettings } from './utils/settings/managedSettingsRuntime.js'
import { SettingsSchema } from './utils/settings/types.js'

export function parseParentManagedSettingsFlag(
  input: string,
  exit: (code: number) => never,
): void {
  try {
    const parsed = safeParseJSON(input)
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      process.stderr.write(
        `Error: --managed-settings ignored: invalid JSON object\n`,
      )
      exit(1)
    }
    const result = SettingsSchema().safeParse(parsed)
    if (!result.success) {
      process.stderr.write(
        `Error: --managed-settings ignored: invalid managed settings object\n`,
      )
      exit(1)
    }
    setParentManagedSettings(result.data)
  } catch (error) {
    if (error instanceof Error && error.message === 'process.exit(1)') throw error
    process.stderr.write(
      `Error processing --managed-settings: ${errorMessage(error)}\n`,
    )
    exit(1)
  }
}
```

若 `safeParseJSON` 导出路径不同，先 Read `src/utils/json.ts` 并使用实际导出。`exit` 参数使用注入而不是直接 `process.exit`，使失败路径可测。

在 `src/main.tsx`：

1. 顶部 imports 添加：

```ts
import { parseParentManagedSettingsFlag } from './mainManagedSettings.js'
```

2. `eagerLoadSettings()` 中，在 `--setting-sources` 解析前添加：

```ts
const managedSettingsJson = eagerParseCliFlag('--managed-settings')
if (managedSettingsJson !== undefined) {
  parseParentManagedSettingsFlag(managedSettingsJson, code => process.exit(code))
}
```

- [ ] **Step 4: 观察 GREEN**

Run: `bun test tests/wp1ManagedParentCli.test.ts`
Expected: PASS、0 fail。

Run: `bun run typecheck`
Expected: exit 0。

- [ ] **Step 5: 提交**

```bash
git add src/mainManagedSettings.ts src/main.tsx tests/wp1ManagedParentCli.test.ts
git commit -m "Accept parent managed settings from the CLI" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 5: SDK `managedSettings` 与 query lease 隔离

**Files:**
- Modify: `src/entrypoints/sdk/runtimeTypes.ts:243-529`
- Modify: `src/utils/sdkQuery.ts`
- Test: `tests/wp1ManagedParentSdkLease.test.ts`

**Interfaces:**
- Consumes: `setParentManagedSettings()`、现有 `QueryEnvironmentLease` / owner snapshot。
- Produces: `Options.managedSettings?: SettingsJson`；当前 owner 的 parent 在初始化时生效，释放时恢复上一 owner；不同 parent 的重叠 query fail-closed。

- [ ] **Step 1: 写 lease 失败测试**

创建 `tests/wp1ManagedParentSdkLease.test.ts`。使用纯状态模拟，不启动模型：

```ts
import { describe, expect, test } from 'bun:test'
import type { SettingsJson } from '../src/entrypoints/sdk/coreTypes.ts'
import {
  acquireManagedParentScope,
  resetManagedParentScopesForTests,
} from '../src/utils/sdkQuery.ts'

const parentA = { permissions: { deny: ['Read(.a)'] } } as SettingsJson
const parentB = { permissions: { deny: ['Read(.b)'] } } as SettingsJson

describe('SDK managed parent scope', () => {
  test('stores and restores parent settings across owner release', () => {
    resetManagedParentScopesForTests()
    const first = acquireManagedParentScope(parentA)
    expect(first.getParent()).toEqual(parentA)
    const second = acquireManagedParentScope(parentB)
    expect(second.getParent()).toEqual(parentB)
    second.release()
    expect(first.getParent()).toEqual(parentA)
    first.release()
    expect(first.getParent()).toBeUndefined()
  })

  test('rejects a running conflicting parent owner', () => {
    resetManagedParentScopesForTests()
    const first = acquireManagedParentScope(parentA)
    first.markRunning()
    expect(() => acquireManagedParentScope(parentB)).toThrow(
      'Conflicting SDK parent managed settings',
    )
    first.release()
    resetManagedParentScopesForTests()
  })
})
```

- [ ] **Step 2: 观察 RED**

Run: `bun test tests/wp1ManagedParentSdkLease.test.ts`
Expected: FAIL，`acquireManagedParentScope` 不存在。

- [ ] **Step 3: 实现 lease-aware parent scope**

创建 `src/utils/managedParentScope.ts`：

```ts
import type { SettingsJson } from '../entrypoints/sdk/coreTypes.js'
import {
  getParentManagedSettings,
  setParentManagedSettings,
} from './settings/managedSettingsRuntime.js'

export type ManagedParentScope = {
  parent: SettingsJson
  getParent(): SettingsJson
  markRunning(): void
  release(): void
}

type ManagedParentOwner = {
  parent: SettingsJson
  running: boolean
}

let owners: ManagedParentOwner[] = []

export function acquireManagedParentScope(
  parent: SettingsJson,
): ManagedParentScope {
  const current = getParentManagedSettings()
  if (current !== undefined && owners.some(owner => owner.running)) {
    const sameParent = JSON.stringify(current) === JSON.stringify(parent)
    if (!sameParent) {
      throw new Error(
        'Conflicting SDK parent managed settings: overlapping queries must share parent settings',
      )
    }
  }

  const owner: ManagedParentOwner = { parent, running: false }
  const previous = owners.at(-1)
  owners.push(owner)
  if (!previous || JSON.stringify(previous.parent) !== JSON.stringify(parent)) {
    setParentManagedSettings(parent)
  }
  let released = false
  return {
    parent,
    getParent: () => getParentManagedSettings(),
    markRunning: () => {
      owner.running = true
    },
    release: () => {
      if (released) return
      released = true
      owners = owners.filter(candidate => candidate !== owner)
      const next = owners.at(-1)
      if (next && JSON.stringify(getParentManagedSettings()) !== JSON.stringify(next.parent)) {
        setParentManagedSettings(next.parent)
      }
      if (owners.length === 0) setParentManagedSettings(undefined)
    },
  }
}

export function resetManagedParentScopesForTests(): void {
  owners = []
  setParentManagedSettings(undefined)
}
```

在 `src/utils/sdkQuery.ts`：

1. imports 添加：

```ts
import { acquireManagedParentScope } from './managedParentScope.js'
```

2. `Options` / `InternalOptions` 的 runtime type 中 `settingSources` 前添加：

```ts
managedSettings?: SettingsJson;
```

导入 `type SettingsJson` 来自 `./coreTypes.js`（若现有文件已从其他类型源导出等价 SettingsJson，使用现有源并保持一个类型身份）。

3. `createSdkQuery` 的 outer state 添加：

```ts
let parentScope: ReturnType<typeof acquireManagedParentScope> | undefined
```

4. `initialize()` 在 options env / ConfigHome 解析后、`registerSdkHooks()` 前执行：

```ts
if (options.managedSettings) {
  parentScope = acquireManagedParentScope(options.managedSettings)
  parentScope.markRunning()
}
```

释放使用现有 cleanup：

```ts
parentScope?.release()
parentScope = undefined
```

`setupPromise.catch()` 与正常 cleanup 的 finally 都要调用；重复释放必须安全。

5. 若 `options.managedSettings` 与当前 active parent 不同且已有 query running，`acquireManagedParentScope` throw 后 setup 失败路径释放 persistence/hooks，不污染当前 owner。

- [ ] **Step 4: 观察 GREEN**

Run: `bun test tests/wp1ManagedParentSdkLease.test.ts tests/sdkQueryLifecycle.test.ts tests/wp1SettingsEnv.test.ts`
Expected: 全部 PASS、0 fail。

Run: `bun run typecheck`
Expected: exit 0。

- [ ] **Step 5: 提交**

```bash
git add src/utils/managedParentScope.ts src/utils/sdkQuery.ts src/entrypoints/sdk/runtimeTypes.ts tests/wp1ManagedParentSdkLease.test.ts
git commit -m "Scope SDK parent managed settings per query" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

### Task 6: dist 验收、矩阵、coverage 与最终门禁

**Files:**
- Create: `tests/integration/config-acceptance/wp1-managed-parents.test.ts`
- Modify: `fixtures/upstream-config/2.1.311/compatibility.yaml`
- Modify: `fixtures/upstream-config/env-consumers.json`
- Modify: `docs/architecture/coverage/upstream-settings-managed-parents.yaml`
- Modify: `docs/architecture/coverage/manifest.yaml`
- Modify: `docs/architecture/INDEX.md`
- Modify: `docs/superpowers/specs/2026-12-08-upstream-settings-managed-parents-design.md`

**Interfaces:**
- Consumes: 前 5 个任务的全部生产接口。
- Produces: 两个 WP1-B 条目 aligned；coverage 登记真实测试；最终质量门全绿。

- [ ] **Step 1: 写真实 dist 失败测试**

创建 `tests/integration/config-acceptance/wp1-managed-parents.test.ts`：

```ts
import { afterEach, describe, expect, test } from 'bun:test'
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

describe('WP1 dist managed and parent settings', () => {
  test('drops parent restrictions under admin first-wins', async () => {
    harness = await createSdkHarness({
      userSettings: {
        managedSourcesBehavior: 'first-wins',
        permissions: { deny: ['Bash'] },
      },
    })
    harness.mock.enqueue({ type: 'text', text: 'first-wins-ok' })
    const query = harness.track(harness.sdk.query({
      prompt: 'Return first-wins-ok',
      options: {
        ...harness.baseOptions,
        managedSettings: {
          permissions: { deny: ['Read'] },
        },
        model: 'wp1-model',
        tools: ['Bash'],
        persistSession: false,
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
      },
    }))
    const { messages, error } = await harness.collect(query)
    expect(error).toBeUndefined()
    expect(success(messages)).toMatchObject({ is_error: false })
    expect(JSON.stringify(messages)).not.toContain('WP1_PARENT_APPLIED')
  })

  test('merges restrictive parent below admin merge and denies the command', async () => {
    harness = await createSdkHarness({
      userSettings: {
        managedSourcesBehavior: 'merge',
        permissions: { allow: ['Bash'] },
      },
    })
    const marker = 'WP1_PARENT_DENIED_6A'
    harness.mock.enqueue(
      {
        type: 'tool_use',
        id: 'wp1-parent-deny',
        name: 'Bash',
        input: { command: 'echo should-not-run', description: 'Check parent deny' },
      },
      { type: 'text', text: 'done' },
    )
    const query = harness.track(harness.sdk.query({
      prompt: 'Run a command restricted by parent settings',
      options: {
        ...harness.baseOptions,
        managedSettings: {
          permissions: { deny: ['Bash'] },
        },
        model: 'wp1-model',
        tools: ['Bash'],
        persistSession: false,
      },
    }))
    const { messages, error } = await harness.collect(query)
    expect(error).toBeUndefined()
    expect(JSON.stringify(messages)).toContain(marker)
    expect(JSON.stringify(messages)).not.toContain('should-not-run')
  })

  test('rejects invalid SDK parent settings before execution', async () => {
    harness = await createSdkHarness()
    const query = harness.sdk.query({
      prompt: 'This query must fail closed',
      options: {
        ...harness.baseOptions,
        managedSettings: { managedSourcesBehavior: 'highest' },
        model: 'wp1-model',
        tools: [],
        persistSession: false,
      },
    })
    const { error } = await harness.collect(query)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('parent managed settings')
  })

  test('uses managed source merge from real settings files', async () => {
    harness = await createSdkHarness()
    const config = join(harness.sandbox.home, '.claude')
    await mkdir(config, { recursive: true })
    await writeFile(join(config, 'settings.json'), JSON.stringify({
      managedSourcesBehavior: 'merge',
      cleanupPeriodDays: 90,
      allowedHttpHookUrls: ['https://admin.example/*'],
    }))
    harness.mock.enqueue({ type: 'text', text: 'merge-ok' })
    const query = harness.track(harness.sdk.query({
      prompt: 'Return merge-ok',
      options: {
        ...harness.baseOptions,
        model: 'wp1-model',
        tools: [],
        persistSession: false,
      },
    }))
    const { messages, error } = await harness.collect(query)
    expect(error).toBeUndefined()
    expect(success(messages)).toMatchObject({ is_error: false })
  })
})
```

若权限 denial 的可观察 marker 不是 `WP1_PARENT_DENIED_6A`，先运行一次观察真实 `tool_result` / `permission_denials` 字段，再把断言改为实际 deny 结果键名；不得把 allow 误写成 deny。

- [ ] **Step 2: 构建并观察 RED**

Run: `bun run build`
Expected: exit 0。

Run: `bun test tests/integration/config-acceptance/wp1-managed-parents.test.ts --timeout 25000`
Expected: 非法 parent 用例和 merge/deny 行为用例 FAIL；若全部通过说明测试未驱动缺口，修正断言后重跑。

- [ ] **Step 3: 修复实现直到 dist GREEN**

只允许修复对应红测的生产代码；不放宽断言、不加 test-only 生产分支。每轮：

Run: `bun run build && bun test tests/integration/config-acceptance/wp1-managed-parents.test.ts --timeout 25000`
Expected: 4 pass、0 fail。

- [ ] **Step 4: 更新 coverage 和 registry**

将实际存在的四个测试文件加入 `docs/architecture/coverage/upstream-settings-managed-parents.yaml`：

```yaml
groups:
  - id: managed-parents-tests
    kind: test
    section: 7
    summary: Managed 来源组合、父层 restrictive-only、CLI/SDK 生命周期与真实 dist 验收
    files:
      - tests/wp1ManagedSettingsCompose.test.ts
      - tests/wp1ParentManagedSettings.test.ts
      - tests/wp1ManagedParentLifecycle.test.ts
      - tests/wp1ManagedParentCli.test.ts
      - tests/wp1ManagedParentSdkLease.test.ts
      - tests/integration/config-acceptance/wp1-managed-parents.test.ts
```

在 `fixtures/upstream-config/env-consumers.json` 的 consumers 中添加两个键：

```json
"managedSourcesBehavior": [
  {
    "file": "src/utils/settings/managedSettingsComposer.ts",
    "purpose": "reads the mode from the highest policy tier and selects first-wins or merge composition"
  },
  {
    "file": "src/utils/settings/types.ts",
    "purpose": "validates the first-wins/merge enum in managed settings"
  }
],
"parentSettingsBehavior": [
  {
    "file": "src/utils/settings/managedSettingsRuntime.ts",
    "purpose": "reads the key from the highest admin tier to drop or merge the restrictive parent slice"
  },
  {
    "file": "src/utils/settings/parentManagedSettingsFilter.ts",
    "purpose": "filters parent managed settings to restrictions before admin composition"
  }
]
```

- [ ] **Step 5: 独立终审**

使用只读独立 reviewer 检查：来源优先级、低 tier 模式不可提升、合并分类、父层 restrictive-only、失败路径、SDK lease 隔离、CLI fail-closed、测试有效性。Critical/Important 修复后复审；只有 0 Critical/Important 后进入矩阵变更。

- [ ] **Step 6: 用户批准 spec 后更新矩阵**

只有用户批准 spec 且独立终审通过后，才更新两个矩阵条目为：

```yaml
status: aligned
verifiedVersion: 2.1.311
currentReview:
  by: kimi
  at: 2026-12-08
  baseline: 2.1.311
spec: upstream-settings-managed-parents
```

implementation/tests/evidence 与六维 status 使用实际生产消费者、测试文件和行为证据；`exclusion: null`。不得重排整份 YAML。

Run: `bun scripts/checkUpstreamConfigImplementationRoadmap.ts --write`
Expected: roadmap 仍为 620 个原始 ID、0 diagnostics。

Run: `bun scripts/checkUpstreamConfigCompatibility.ts --mode final`
Expected: `99 aligned / 614 ignored`，0 diagnostics。

把 spec、coverage、manifest、INDEX 的状态从 draft 改为 approved，仅以用户批准为依据。

- [ ] **Step 7: 最终质量门**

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

Expected: 全部 exit 0；矩阵为 99 aligned / 614 ignored / 8 blocked / 10 excluded；final/roadmap/design 均 0 diagnostics；无新增无原因 skip。

- [ ] **Step 8: 提交矩阵与文档**

```bash
git add fixtures/upstream-config/2.1.311/compatibility.yaml fixtures/upstream-config/env-consumers.json docs/architecture/coverage/upstream-settings-managed-parents.yaml docs/architecture/coverage/manifest.yaml docs/architecture/INDEX.md docs/superpowers/specs/2026-12-08-upstream-settings-managed-parents-design.md
git commit -m "Align WP1 managed sources and parent settings" -m "Co-Authored-By: Kimi <noreply@anthropic.com>"
```

- [ ] **Step 9: 更新 PR 证据，不合并**

PR #17 body 增加 WP1-B 两项 aligned、测试与评审证据；新 head 推送后等待 CI，通过后才写入 CI run URL。**不合并 PR，除非用户另行明确确认。**

```bash
git push origin worktree-upstream-config-b0
```

若 CI 失败，修复后重新推送并等待绿色；不得把 pending/failure 写成通过。
