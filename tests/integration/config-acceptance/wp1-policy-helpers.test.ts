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
