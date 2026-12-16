import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { query } from '../src/query.ts'
import type { QueryDeps } from '../src/query/deps.ts'
import { getDefaultAppState } from '../src/state/AppStateStore.ts'
import type { ToolUseContext } from '../src/Tool.ts'
import { createAbortController } from '../src/utils/abortController.ts'
import { enableConfigs } from '../src/utils/config.ts'
import { createFileStateCacheWithSizeLimit } from '../src/utils/fileStateCache.ts'
import {
  createAssistantMessage,
  createUserMessage,
} from '../src/utils/messages.ts'
import { getPlatform } from '../src/utils/platform.ts'
import { runWithParentSnapshot } from '../src/utils/sdkQueryScope.ts'
import {
  disposePolicyHelper,
  refreshPolicyHelper,
  runPolicyHelperPass,
} from '../src/utils/settings/policyHelperRuntime.ts'
import { asSystemPrompt } from '../src/utils/systemPromptType.ts'
import type { SettingsJson } from '../src/utils/settings/types.ts'

const originalNodeEnv = process.env.NODE_ENV
afterEach(async () => {
  await disposePolicyHelper()
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalNodeEnv
})

async function captureModelRequest(): Promise<{
  systemPrompt: string[]
  messageText: string
}> {
  enableConfigs()
  const appState = getDefaultAppState()
  const toolUseContext = {
    options: {
      commands: [],
      debug: false,
      mainLoopModel: 'offline-test-model',
      tools: [],
      verbose: false,
      thinkingConfig: { type: 'disabled' },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: [], allAgents: [] },
    },
    abortController: createAbortController(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    getAppState: () => appState,
    setAppState: () => {},
    messages: [],
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  } as unknown as ToolUseContext
  let captured: { systemPrompt: string[]; messageText: string } | undefined
  const deps = {
    callModel: async function* (args: { systemPrompt: string[]; messages: Array<{ message?: { content?: unknown } }> }) {
      captured = {
        systemPrompt: args.systemPrompt,
        messageText: JSON.stringify(args.messages),
      }
      yield createAssistantMessage({ content: 'offline response' })
    },
    microcompact: async (messages: unknown) => ({ messages }),
    autocompact: async () => ({}),
    uuid: () => randomUUID(),
  } as unknown as QueryDeps
  for await (const _message of query({
    messages: [createUserMessage({ content: 'offline prompt' })],
    systemPrompt: asSystemPrompt(['base prompt', 'caller addendum']),
    userContext: { claudeMd: 'file instructions' },
    systemContext: {},
    canUseTool: async () => {
      throw new Error('no tools expected')
    },
    toolUseContext,
    querySource: 'sdk',
    deps,
  })) {
    // Drain the real query loop through its final result.
  }
  if (!captured) throw new Error('model request was not captured')
  return captured
}

describe('policy helper prompt side channels', () => {
  test('isolates SDK owner side channels and preserves the surviving owner after cleanup', async () => {
    process.env.NODE_ENV = 'production'
    const os = getPlatform()
    const a = {}
    const b = {}
    const publish = (owner: object, suffix: string) =>
      runWithParentSnapshot(undefined, () => runPolicyHelperPass({
        document: {
          source: 'file',
          settings: { policyHelper: { path: `/opt/${suffix}` } },
          verified: true,
          approved: true,
        },
        platform: os,
        runner: async () => ({
          attempts: 1,
          output: {
            claudeMd: `managed instructions ${suffix}`,
            appendSystemPrompt: `managed addendum ${suffix}`,
          },
        }),
        schedule: false,
      }), owner)
    await publish(a, 'A')
    await publish(b, 'B')

    const requestA = await runWithParentSnapshot(undefined, captureModelRequest, a)
    expect(requestA.systemPrompt).toContain('managed addendum A')
    expect(requestA.systemPrompt).not.toContain('managed addendum B')
    expect(requestA.messageText).toContain('managed instructions A')
    expect(requestA.messageText).not.toContain('managed instructions B')

    await runWithParentSnapshot(undefined, () => disposePolicyHelper(), a)
    const requestB = await runWithParentSnapshot(undefined, captureModelRequest, b)
    expect(requestB.systemPrompt).toContain('managed addendum B')
    expect(requestB.systemPrompt).not.toContain('managed addendum A')
    expect(requestB.messageText).toContain('managed instructions B')
    await runWithParentSnapshot(undefined, () => disposePolicyHelper(), b)
  })

  test('enters first and refreshed model requests for a local helper, never a remote helper or a disposed runtime', async () => {
    process.env.NODE_ENV = 'production'
    const os = getPlatform()
    let output = {
      claudeMd: 'managed instructions one',
      appendSystemPrompt: 'managed addendum one',
    }
    await runPolicyHelperPass({
      document: {
        source: 'file',
        settings: { policyHelper: { path: '/opt/local' } },
        verified: true,
        approved: true,
      },
      platform: os,
      runner: async () => ({ attempts: 1, output }),
      schedule: false,
    })

    const first = await captureModelRequest()
    expect(first.systemPrompt).toEqual([
      'base prompt',
      'caller addendum',
      'managed addendum one',
    ])
    expect(first.messageText).toContain('file instructions')
    expect(first.messageText).toContain('managed instructions one')

    output = {
      claudeMd: 'managed instructions two',
      appendSystemPrompt: 'managed addendum two',
    }
    await refreshPolicyHelper()
    const second = await captureModelRequest()
    expect(second.systemPrompt).toContain('managed addendum two')
    expect(second.systemPrompt).not.toContain('managed addendum one')
    expect(second.messageText).toContain('managed instructions two')
    expect(second.messageText).not.toContain('managed instructions one')

    await runPolicyHelperPass({
      document: {
        source: 'remote',
        settings: {
          policyHelpers: { [os]: { path: '/opt/remote' } },
        } as SettingsJson,
        verified: true,
        approved: true,
      },
      platform: os,
      runner: async () => ({
        attempts: 1,
        output: {
          claudeMd: 'remote instructions must not inject',
          appendSystemPrompt: 'remote addendum must not inject',
        },
      }),
      schedule: false,
    })
    const remote = await captureModelRequest()
    expect(remote.systemPrompt).toEqual(['base prompt', 'caller addendum'])
    expect(remote.messageText).not.toContain('remote instructions must not inject')

    await disposePolicyHelper()
    const disposed = await captureModelRequest()
    expect(disposed.systemPrompt).toEqual(['base prompt', 'caller addendum'])
    expect(disposed.messageText).not.toContain('managed instructions two')
  })
})
