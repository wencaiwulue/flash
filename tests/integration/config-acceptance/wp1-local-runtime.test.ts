import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKResultSuccess } from '../../../src/entrypoints/sdk/coreTypes.ts'
import { canonicalizePath, sanitizePath } from '../../../src/utils/sessionStoragePortable.ts'
import { createSdkHarness, type SdkHarness } from '../support/sdk.ts'
import { createResponseGate } from '../support/mock-anthropic.ts'

let harness: SdkHarness | undefined
let redirectedRoot: string | undefined
afterEach(async () => {
  if (harness) await harness.cleanup()
  harness = undefined
  if (redirectedRoot) await rm(redirectedRoot, { recursive: true, force: true })
  redirectedRoot = undefined
})

function success(messages: Awaited<ReturnType<SdkHarness['collect']>>['messages']) {
  return messages.find(
    (message): message is SDKResultSuccess =>
      message.type === 'result' && message.subtype === 'success',
  )
}

describe('WP1 dist local runtime', () => {
  test('redirects config home from user settings and writes the named transcript', async () => {
    redirectedRoot = join(tmpdir(), `wp1-redirect-${randomUUID()}`)
    const redirectedConfig = redirectedRoot
    harness = await createSdkHarness({
      userSettings: { env: { CLAUDE_CONFIG_DIR: redirectedConfig } },
    })
    const defaultConfig = join(harness.sandbox.home, '.claude')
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
    harness = await createSdkHarness({
      userSettings: { env: { WP1_DIST_SETTINGS: 'settings-env-ok' } },
    })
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

  test('keeps shared settings alive until the last overlapping query closes', async () => {
    redirectedRoot = join(tmpdir(), `wp1-overlap-${randomUUID()}`)
    const redirectedConfig = redirectedRoot
    harness = await createSdkHarness({
      userSettings: { env: { CLAUDE_CONFIG_DIR: redirectedConfig } },
    })
    await mkdir(redirectedConfig, { recursive: true })
    await writeFile(join(redirectedConfig, 'settings.json'), JSON.stringify({
      env: { WP1_OVERLAP_VALUE: 'overlap-ok' },
    }))
    const queryEnv = {
      ...harness.baseOptions.env,
      CLAUDE_CONFIG_DIR: undefined,
    }
    const firstGate = createResponseGate()
    const secondGate = createResponseGate()
    harness.mock.enqueue(
      { type: 'text', text: 'first done', gate: firstGate },
      {
        type: 'tool_use',
        id: 'wp1-overlap-bash',
        name: 'Bash',
        input: {
          command: "printf '%s' \"$WP1_OVERLAP_VALUE\"",
          description: 'Read shared settings after the first query closes',
        },
        gate: secondGate,
      },
      { type: 'text', text: 'second done' },
    )
    const first = harness.track(harness.sdk.query({
      prompt: 'Hold the first query',
      options: {
        ...harness.baseOptions,
        env: queryEnv,
        model: 'wp1-model',
        tools: [],
        persistSession: false,
      },
    }))
    const firstCollection = harness.collect(first)
    await harness.waitFor(() => harness.mock.requests.length === 1)

    const second = harness.track(harness.sdk.query({
      prompt: 'Read shared settings after the first query closes',
      options: {
        ...harness.baseOptions,
        env: queryEnv,
        model: 'wp1-model',
        tools: ['Bash'],
        persistSession: false,
        canUseTool: async (_name, input) => ({
          behavior: 'allow',
          updatedInput: input,
        }),
      },
    }))
    const secondCollection = harness.collect(second)
    await harness.waitFor(() => harness.mock.requests.length === 2)
    expect(process.env.WP1_OVERLAP_VALUE).toBe('overlap-ok')

    firstGate.release()
    await first.close('Close first query while second remains active')
    await firstCollection
    secondGate.release()
    const { messages, error } = await secondCollection
    expect(error).toBeUndefined()
    expect(JSON.stringify(messages)).toContain('overlap-ok')
    await second.close('Close final overlapping query')
    expect(process.env.WP1_OVERLAP_VALUE).toBeUndefined()
  })

  test('rejects a conflicting overlapping query before any environment write', async () => {
    harness = await createSdkHarness()
    const gate = createResponseGate()
    harness.mock.enqueue({ type: 'text', text: 'first done', gate })
    const first = harness.track(harness.sdk.query({
      prompt: 'Hold the first environment',
      options: {
        ...harness.baseOptions,
        env: { ...harness.baseOptions.env, WP1_CONFLICT: 'first' },
        model: 'wp1-model',
        tools: [],
        persistSession: false,
      },
    }))
    const firstCollection = harness.collect(first)
    await harness.waitFor(() => harness.mock.requests.length === 1)

    const second = harness.sdk.query({
      prompt: 'This conflicting query must not mutate the first environment',
      options: {
        ...harness.baseOptions,
        env: { ...harness.baseOptions.env, WP1_CONFLICT: 'second' },
        model: 'wp1-model',
        tools: [],
        persistSession: false,
      },
    })
    const { error } = await harness.collect(second)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('Conflicting SDK query environments')
    expect(process.env.WP1_CONFLICT).toBe('first')

    gate.release()
    await first.close('Close first after rejected conflict')
    await firstCollection
    expect(process.env.WP1_CONFLICT).toBeUndefined()
  })

  test('clears stale values and launch snapshots during idle owner takeover', async () => {
    const originalTakeover = process.env.WP1_TAKEOVER
    const originalOtel = process.env.OTEL_LOGS_EXPORTER
    harness = await createSdkHarness({
      projectSettings: { env: { OTEL_LOGS_EXPORTER: 'none' } },
    })
    const first = harness.track(harness.sdk.query({
      prompt: 'Initialize the idle first owner',
      options: {
        ...harness.baseOptions,
        env: { ...harness.baseOptions.env, WP1_TAKEOVER: 'first' },
        model: 'wp1-model',
        tools: [],
        persistSession: false,
      },
    }))
    await first.supportedModels()

    harness.mock.enqueue(
      {
        type: 'tool_use',
        id: 'wp1-takeover-bash',
        name: 'Bash',
        input: {
          command: "printf '%s|%s' \"${WP1_TAKEOVER-unset}\" \"$OTEL_LOGS_EXPORTER\"",
          description: 'Check idle takeover environment',
        },
      },
      { type: 'text', text: 'done' },
    )
    const second = harness.track(harness.sdk.query({
      prompt: 'Run with a distinct idle environment',
      options: {
        ...harness.baseOptions,
        env: {
          ...harness.baseOptions.env,
          WP1_TAKEOVER: undefined,
          OTEL_LOGS_EXPORTER: 'otlp',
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
    const { messages, error } = await harness.collect(second)
    expect(error).toBeUndefined()
    expect(JSON.stringify(messages)).toContain('unset|otlp')

    await second.close('Return to the first owner')
    expect(process.env.WP1_TAKEOVER).toBe('first')
    expect(process.env.OTEL_LOGS_EXPORTER).toBe('none')
    await first.close('Restore the host')
    expect(process.env.WP1_TAKEOVER).toBe(originalTakeover)
    expect(process.env.OTEL_LOGS_EXPORTER).toBe(originalOtel)
  })

  test('pins the default config home before settings can change HOME', async () => {
    redirectedRoot = join(tmpdir(), `wp1-home-change-${randomUUID()}`)
    const redirectedHome = redirectedRoot
    harness = await createSdkHarness({
      userSettings: { env: { HOME: redirectedHome } },
    })
    harness.mock.enqueue({ type: 'text', text: 'home-pinned' })
    const defaultConfig = join(harness.sandbox.home, '.claude')
    const projectPath = await canonicalizePath(harness.sandbox.project)
    const expectedProjectDir = join(
      defaultConfig,
      'projects',
      sanitizePath(projectPath),
    )
    const query = harness.track(harness.sdk.query({
      prompt: 'Return home-pinned',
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
    const sessionId = success(messages)?.session_id
    expect(typeof sessionId).toBe('string')
    expect(existsSync(join(
      expectedProjectDir,
      `${sessionId}.jsonl`,
    ))).toBe(true)
    expect(existsSync(join(
      redirectedHome,
      '.claude',
      'projects',
      'work',
      `${sessionId}.jsonl`,
    ))).toBe(false)
  })
})
