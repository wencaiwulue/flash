import { afterEach, describe, expect, test } from 'bun:test'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SDKResultSuccess } from '../../../src/entrypoints/sdk/coreTypes.ts'
import { distSdkPath } from '../support/dist-fixture.ts'
import type { RecordedRequest } from '../support/mock-anthropic.ts'
import {
  createSdkHarness,
  type DistSdk,
  type SdkHarness,
} from '../support/sdk.ts'

const TEST_TIMEOUT_MS = 25_000
let harness: SdkHarness | undefined

async function createFreshDistHarness(): Promise<SdkHarness> {
  const current = await createSdkHarness()
  // Bun deduplicates file-URL query strings. Copy the unmodified dist artifact
  // into each isolated HOME solely to reset module-local policy caches between
  // tests; this is the same real build, not a mock or a separate build.
  const sdkPath = await distSdkPath()
  const isolatedDist = join(current.sandbox.home, 'dist')
  await mkdir(isolatedDist)
  const isolatedSdk = join(isolatedDist, 'sdk.mjs')
  await copyFile(sdkPath, isolatedSdk)
  for await (const file of new Bun.Glob('fsevents-*.node').scan({
    cwd: dirname(sdkPath),
    onlyFiles: true,
  })) {
    await copyFile(join(dirname(sdkPath), file), join(isolatedDist, file))
  }
  current.sdk = await import(pathToFileURL(isolatedSdk).href) as DistSdk
  return current
}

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

async function loadOfflineManagedSettings(
  current: SdkHarness,
  settings: Record<string, unknown>,
): Promise<void> {
  // The external dist build intentionally removes the ant-only managed-path
  // override. Use the existing on-disk remote-managed cache instead: a real
  // admin tier from a local file, with no MDM or managed-service access.
  await writeFile(
    join(current.sandbox.home, '.claude', 'remote-settings.json'),
    JSON.stringify(settings),
  )
  const bootstrap = current.track(current.sdk.query({
    prompt: 'Initialize the offline managed cache without running a model',
    options: {
      ...current.baseOptions,
      env: {
        ...current.baseOptions.env,
        // The existing eligibility check accepts the fake API key only with a
        // first-party/default base URL. No model or remote-settings fetch runs
        // during this setup-only getSettings call.
        ANTHROPIC_BASE_URL: undefined,
      },
      model: 'wp1-model',
      tools: [],
      persistSession: false,
    },
  }))
  try {
    const loaded = await bootstrap.getSettings()
    expect(
      loaded.sources.some(source => source.source === 'policySettings'),
    ).toBe(true)
  } finally {
    await bootstrap.close('Offline managed cache initialized')
  }
  expect(
    current.mock.requests.filter(request => request.path === '/v1/messages'),
  ).toHaveLength(0)
}

function toolResult(request: RecordedRequest, toolUseId: string): Record<string, unknown> {
  const messages = request.body?.messages
  if (!Array.isArray(messages)) throw new Error('Model request has no messages')
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const content = (message as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (
        (block as { type?: unknown }).type === 'tool_result' &&
        (block as { tool_use_id?: unknown }).tool_use_id === toolUseId
      ) {
        return block as Record<string, unknown>
      }
    }
  }
  throw new Error(`No tool_result for ${toolUseId}`)
}

async function expectMissing(path: string): Promise<void> {
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
}

describe('WP1 dist managed and parent settings', () => {
  test('drops parent restrictions under admin first-wins', async () => {
    harness = await createFreshDistHarness()
    await loadOfflineManagedSettings(harness, {
      managedSourcesBehavior: 'first-wins',
      permissions: { deny: ['Read'] },
    })
    const toolUseId = 'wp1-parent-dropped'
    const outputMarker = 'WP1_PARENT_DROPPED_6A'
    const outputPath = join(harness.sandbox.project, 'parent-dropped.txt')
    const command = `printf '%s' '${outputMarker}' > ${JSON.stringify(outputPath)}`
    harness.mock.enqueue(
      {
        type: 'tool_use',
        id: toolUseId,
        name: 'Bash',
        input: { command, description: 'Verify the parent deny was dropped' },
      },
      { type: 'text', text: 'first-wins-ok' },
    )
    const query = harness.track(harness.sdk.query({
      prompt: 'Run the command allowed by admin first-wins',
      options: {
        ...harness.baseOptions,
        managedSettings: {
          permissions: { deny: ['Bash'] },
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

    const settings = await query.getSettings()
    const policy = settings.sources.find(source => source.source === 'policySettings')
    expect(policy?.settings.permissions).toEqual({ deny: ['Read'] })

    const { messages, error } = await harness.collect(query)
    expect(error).toBeUndefined()
    expect(await readFile(outputPath, 'utf8')).toBe(outputMarker)
    expect(success(messages)).toMatchObject({ is_error: false })
    expect(success(messages)?.permission_denials ?? []).toHaveLength(0)
  }, TEST_TIMEOUT_MS)

  test('merges restrictive parent below admin merge and denies the command', async () => {
    harness = await createFreshDistHarness()
    await loadOfflineManagedSettings(harness, {
      managedSourcesBehavior: 'merge',
      parentSettingsBehavior: 'merge',
      permissions: { allow: ['Bash'] },
    })
    const toolUseId = 'wp1-parent-denied'
    const outputPath = join(harness.sandbox.project, 'parent-denied.txt')
    const command = `printf '%s' 'WP1_PARENT_SHOULD_NOT_RUN_6B' > ${JSON.stringify(outputPath)}`
    harness.mock.enqueue(
      {
        type: 'tool_use',
        id: toolUseId,
        name: 'Bash',
        input: { command, description: 'Attempt a parent-denied command' },
      },
      { type: 'text', text: 'merge-denied-ok' },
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
        // Even an explicit SDK allow must not override the merged policy deny.
        canUseTool: async (_name, input) => ({
          behavior: 'allow',
          updatedInput: input,
        }),
      },
    }))

    const settings = await query.getSettings()
    const policy = settings.sources.find(source => source.source === 'policySettings')
    expect(policy?.settings.permissions).toMatchObject({
      allow: ['Bash'],
      deny: ['Bash'],
    })

    const { messages, error } = await harness.collect(query)
    expect(error).toBeUndefined()
    await expectMissing(outputPath)
    const requests = harness.mock.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    const deniedResult = toolResult(requests[1]!, toolUseId)
    expect(deniedResult.is_error).toBe(true)
    expect(JSON.stringify(deniedResult.content)).toContain('No such tool available: Bash')
    // The restrictive parent removes Bash while the SDK tool pool is built,
    // before canUseTool or the permission_denials result path can run.
    expect(success(messages)).toMatchObject({
      is_error: false,
      permission_denials: [],
    })
  }, TEST_TIMEOUT_MS)

  test('drops parent by default when only admin source merge is enabled', async () => {
    harness = await createFreshDistHarness()
    await loadOfflineManagedSettings(harness, {
      managedSourcesBehavior: 'merge',
      permissions: { allow: ['Bash'] },
    })
    const outputMarker = 'WP1_PARENT_DEFAULT_DROPPED_6C'
    const outputPath = join(harness.sandbox.project, 'parent-default-dropped.txt')
    const command = `printf '%s' '${outputMarker}' > ${JSON.stringify(outputPath)}`
    harness.mock.enqueue(
      {
        type: 'tool_use',
        id: 'wp1-parent-default-dropped',
        name: 'Bash',
        input: { command, description: 'Verify independent parent defaults' },
      },
      { type: 'text', text: 'parent-default-dropped-ok' },
    )
    const query = harness.track(harness.sdk.query({
      prompt: 'Run the command while parent behavior uses its independent default',
      options: {
        ...harness.baseOptions,
        managedSettings: { permissions: { deny: ['Bash'] } },
        model: 'wp1-model',
        tools: ['Bash'],
        persistSession: false,
        canUseTool: async (_name, input) => ({
          behavior: 'allow',
          updatedInput: input,
        }),
      },
    }))
    const settings = await query.getSettings()
    const policy = settings.sources.find(source => source.source === 'policySettings')
    expect(policy?.settings.permissions).toEqual({ allow: ['Bash'] })
    const { messages, error } = await harness.collect(query)
    expect(error).toBeUndefined()
    expect(await readFile(outputPath, 'utf8')).toBe(outputMarker)
    expect(success(messages)?.permission_denials ?? []).toHaveLength(0)
  }, TEST_TIMEOUT_MS)

  test('rejects invalid SDK parent settings before execution', async () => {
    harness = await createFreshDistHarness()
    const query = harness.sdk.query({
      prompt: 'This query must fail closed',
      options: {
        ...harness.baseOptions,
        managedSettings: { managedSourcesBehavior: 'highest' } as never,
        model: 'wp1-model',
        tools: [],
        persistSession: false,
      },
    })
    const { error } = await harness.collect(query)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('parent managed settings')
    expect(
      harness.mock.requests.filter(request => request.path === '/v1/messages'),
    ).toHaveLength(0)
  }, TEST_TIMEOUT_MS)

  test('uses managed source merge from a real managed settings file', async () => {
    harness = await createFreshDistHarness()
    await loadOfflineManagedSettings(harness, {
      managedSourcesBehavior: 'merge',
      parentSettingsBehavior: 'merge',
      cleanupPeriodDays: 90,
      allowedHttpHookUrls: ['https://admin.example/*'],
    })

    harness.mock.enqueue({ type: 'text', text: 'merge-ok' })
    const query = harness.track(harness.sdk.query({
      prompt: 'Return merge-ok',
      options: {
        ...harness.baseOptions,
        managedSettings: {
          permissions: { deny: ['Read(.managed-file-parent)'] },
          sandbox: {
            network: { deniedDomains: ['danger.example'] },
            credentials: {
              files: [{
                path: '/creds.json',
                mode: 'mask',
                injectHosts: ['must-not-inject.example'],
              }],
            },
          },
          env: { WP1_PARENT_MUST_NOT_LEAK: 'secret' },
        },
        model: 'wp1-model',
        tools: [],
        persistSession: false,
      },
    }))
    const settings = await query.getSettings()
    const policy = settings.sources.find(source => source.source === 'policySettings')
    expect(policy?.settings).toMatchObject({
      cleanupPeriodDays: 90,
      allowedHttpHookUrls: ['https://admin.example/*'],
      permissions: { deny: ['Read(.managed-file-parent)'] },
      sandbox: {
        network: { deniedDomains: ['danger.example'] },
        credentials: {
          files: [{ path: '/creds.json', mode: 'mask', injectHosts: [] }],
        },
      },
    })
    expect(policy?.settings.managedSourcesBehavior).toBeUndefined()
    expect(policy?.settings.env).toBeUndefined()

    const { messages, error } = await harness.collect(query)
    expect(error).toBeUndefined()
    expect(success(messages)).toMatchObject({ is_error: false, result: 'merge-ok' })
  }, TEST_TIMEOUT_MS)
})
