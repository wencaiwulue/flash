import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, copyFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { distSdkPath } from '../support/dist-fixture.ts'
import { createSdkHarness, type DistSdk, type SdkHarness } from '../support/sdk.ts'
import { MOCK_API_KEY } from '../support/mock-anthropic.ts'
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

async function writeLocalPromptHelper(claudeMd: string, appendSystemPrompt: string): Promise<void> {
  const helper = join(harness!.sandbox.home, 'prompt-policy-helper')
  await writeFile(
    helper,
    `#!/bin/sh\nprintf '%s' ${JSON.stringify(JSON.stringify({ claudeMd, appendSystemPrompt }))}\n`,
    { mode: 0o700 },
  )
  await chmod(helper, 0o700)
  await writeFile(
    join(harness!.sandbox.managedDir, 'managed-settings.json'),
    JSON.stringify({ policyHelper: { path: helper } }),
  )
}

const repoRoot = join(import.meta.dir, '..', '..', '..')

function sourceManagedPathDouble(): string {
  return `
    import { mock } from 'bun:test'
    const root = ${JSON.stringify(repoRoot)}
    const managedPath = await import(root + '/src/utils/settings/managedPath.ts?actual')
    mock.module(root + '/src/utils/settings/managedPath.js', () => ({
      ...managedPath,
      getManagedFilePath: () => ${JSON.stringify(harness!.sandbox.managedDir)},
    }))
    mock.module(root + '/src/coordinator/coordinatorMode.js', () => ({
      getCoordinatorUserContext: () => ({}),
      getCoordinatorSystemPrompt: () => '',
      isCoordinatorMode: () => false,
      matchSessionMode: () => undefined,
    }))
    delete process.env.USER_TYPE
  `
}

function sourceOptionsEnv(): Record<string, string> {
  return {
    ...harness!.sandbox.env,
    ANTHROPIC_API_KEY: MOCK_API_KEY,
    ANTHROPIC_BASE_URL: harness!.mock.url,
    CLAUDE_CONFIG_DIR: join(harness!.sandbox.home, '.claude'),
    NODE_ENV: 'production',
  }
}

async function runSourceChild(script: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([
    process.execPath,
    '--feature=COORDINATOR_MODE',
    '-e', script,
  ], {
    cwd: repoRoot,
    env: sourceOptionsEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdout = await new Response(child.stdout).text()
  const stderr = await new Response(child.stderr).text()
  const code = await child.exited
  return { code, stdout, stderr }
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

  test('injects local helper side channels into the first and subsequent real SDK model requests', async () => {
    harness = await createSdkHarness()
    await writeLocalPromptHelper('sdk managed instructions', 'sdk managed addendum')
    harness.mock.enqueue(
      { type: 'text', text: 'sdk first done' },
      { type: 'text', text: 'sdk second done' },
    )
    const result = await runSourceChild(`
      ${sourceManagedPathDouble()}
      const { query } = await import(root + '/src/entrypoints/agentSdkTypes.ts')
      async function* prompts() {
        for (const content of ['First SDK prompt', 'Second SDK prompt']) {
          yield {
            type: 'user',
            message: { role: 'user', content },
            parent_tool_use_id: null,
            session_id: '',
            uuid: crypto.randomUUID(),
          }
        }
      }
      const q = query({
        prompt: prompts(),
        options: {
          cwd: ${JSON.stringify(harness!.sandbox.project)},
          env: ${JSON.stringify(sourceOptionsEnv())},
          model: 'wp1c-model', tools: [], persistSession: false,
        },
      })
      let results = 0
      try {
        for await (const message of q) {
          if (message.type === 'result') {
            if (message.subtype !== 'success' || message.is_error) {
              throw new Error(JSON.stringify(message))
            }
            results++
          }
        }
      } finally {
        await q.close('source SDK side-channel test complete').catch(() => {})
      }
      console.log('__WP1C_SOURCE_SDK__' + JSON.stringify({ results }))
    `)
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('__WP1C_SOURCE_SDK__{"results":2}')
    const requests = harness.mock.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(JSON.stringify(request.body)).toContain('sdk managed instructions')
      expect(JSON.stringify(request.body)).toContain('sdk managed addendum')
    }
  }, TEST_TIMEOUT_MS)

  test('injects local helper side channels into the first and follow-up real CLI model requests', async () => {
    harness = await createSdkHarness()
    await writeLocalPromptHelper('cli managed instructions', 'cli managed addendum')
    harness.mock.enqueue(
      {
        type: 'tool_use', id: 'wp1c-cli-side-channel', name: 'Bash',
        input: { command: 'printf cli-side-channel-ok', description: 'Offline side-channel probe' },
      },
      { type: 'text', text: 'cli second done' },
    )
    const result = await runSourceChild(`
      ${sourceManagedPathDouble()}
      process.argv = [
        process.execPath,
        root + '/src/entrypoints/cli.tsx',
        '-p', 'Use Bash once, then finish',
        '--allowedTools', 'Bash',
        '--permission-mode', 'bypassPermissions',
        '--output-format', 'json',
      ]
      await import(root + '/src/entrypoints/cli.tsx')
    `)
    expect(result).toMatchObject({ code: 0, stderr: '' })
    const requests = harness.mock.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(JSON.stringify(request.body)).toContain('cli managed instructions')
      expect(JSON.stringify(request.body)).toContain('cli managed addendum')
    }
  }, TEST_TIMEOUT_MS)
})
