import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKResultSuccess } from '../../../src/entrypoints/sdk/coreTypes.ts'
import { createSdkHarness, type SdkHarness } from '../support/sdk.ts'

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
})
