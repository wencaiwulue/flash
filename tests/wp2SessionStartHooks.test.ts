import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Message } from '../src/types/message.ts'
Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })
const {
  SessionStartHookInputSchema,
  SessionStartHookSpecificOutputSchema,
} = await import('../src/entrypoints/sdk/coreSchemas.ts')
const {
  deriveResumeCacheFields,
  takeInitialUserMessage,
  takeLateInitialUserMessage,
  captureLateSessionStartResponse,
  pollLateSessionStartResponses,
  takeSessionStartReloadSkills,
} = await import('../src/utils/sessionStart.ts')
const {
  getWatchedPathsForTesting,
  initializeFileChangedWatcher,
  resetFileChangedWatcherForTesting,
  updateWatchPaths,
} = await import('../src/utils/hooks/fileChangedWatcher.ts')
const {
  finalizeQueryScope,
  runWithParentSnapshot,
} = await import('../src/utils/sdkQueryScope.ts')
const { processSessionStartHooks } = await import('../src/utils/sessionStart.ts')
const { getCurrentSessionTitle } = await import('../src/utils/sessionStorage.ts')
const { clearRegisteredHooks, registerHookCallbacks } = await import('../src/bootstrap/state.ts')

const home = mkdtempSync(join(tmpdir(), 'wp2-session-start-'))
const originalHome = process.env.HOME
const originalConfig = process.env.CLAUDE_CONFIG_DIR
const ownerA = {}
const ownerB = {}
process.env.HOME = home
process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')

beforeAll(() => {
  Object.assign(globalThis, { MACRO: {
    VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
  } })
})
beforeEach(() => {
  resetFileChangedWatcherForTesting()
})
afterAll(async () => {
  await runWithParentSnapshot(undefined, () => resetFileChangedWatcherForTesting(), ownerA)
  await runWithParentSnapshot(undefined, () => resetFileChangedWatcherForTesting(), ownerB)
  resetFileChangedWatcherForTesting()
  finalizeQueryScope(ownerA)
  finalizeQueryScope(ownerB)
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfig
  rmSync(home, { recursive: true, force: true })
})

function resumed(hourCache: boolean): Message[] {
  return [{
    type: 'assistant', uuid: randomUUID(), timestamp: '2026-12-19T00:00:00.000Z',
    message: {
      id: 'msg_resume', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'ORIGINAL' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: {
        input_tokens: 80, output_tokens: 20,
        cache_creation_input_tokens: 10, cache_read_input_tokens: 10,
        cache_creation: hourCache
          ? { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10 }
          : { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 0 },
      },
    },
  } as unknown as Message]
}

describe('WP2-B SessionStart baseline', () => {
  test('schema accepts five sources, title/cache inputs and title/reload outputs', () => {
    for (const source of ['startup', 'resume', 'clear', 'compact', 'fork'] as const) {
      expect(SessionStartHookInputSchema().safeParse({
        session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
        hook_event_name: 'SessionStart', source, session_title: 'TITLE',
        seconds_since_last_response: 3, context_tokens: 120,
        prompt_cache_likely_expired: false, estimated_cache_write_usd: 0.00045,
      }).success).toBe(true)
    }
    expect(SessionStartHookSpecificOutputSchema().parse({
      hookEventName: 'SessionStart', initialUserMessage: 'INITIAL', title: 'TITLE',
      sessionTitle: 'TITLE', reloadSkills: true, watchPaths: ['/tmp/a'],
    })).toMatchObject({ title: 'TITLE', sessionTitle: 'TITLE', reloadSkills: true })
  })

  test('resume/fork cache fields are pure transcript/model/TTL derivation', () => {
    const now = Date.parse('2026-12-19T00:06:00.000Z')
    expect(deriveResumeCacheFields(resumed(false), 'claude-sonnet-4-5', now)).toEqual({
      seconds_since_last_response: 360,
      context_tokens: 120,
      prompt_cache_likely_expired: true,
      estimated_cache_write_usd: 0.00045,
    })
    expect(deriveResumeCacheFields(resumed(true), 'claude-sonnet-4-5', now))
      .toMatchObject({ prompt_cache_likely_expired: false })
    expect(deriveResumeCacheFields([], 'claude-sonnet-4-5', now)).toEqual({})
    expect(deriveResumeCacheFields(resumed(false), 'claude-sonnet-4-5', now))
      .toEqual(deriveResumeCacheFields(resumed(false), 'claude-sonnet-4-5', now))
  })

  test('initial is consumed once and late plugin initial/title is ignored', async () => {
    await runWithParentSnapshot(undefined, async () => {
      expect(captureLateSessionStartResponse({
        hookSpecificOutput: {
          hookEventName: 'SessionStart', initialUserMessage: 'PLUGIN_LATE',
          sessionTitle: 'PLUGIN_TITLE', reloadSkills: true,
        },
      }, 'plugin@local')).toBeUndefined()
      expect(takeLateInitialUserMessage()).toBeUndefined()
      expect(takeSessionStartReloadSkills()).toBe(true)
      expect(takeSessionStartReloadSkills()).toBe(false)
      expect(captureLateSessionStartResponse({
        hookSpecificOutput: {
          hookEventName: 'SessionStart', initialUserMessage: 'LOCAL_LATE',
          sessionTitle: 'LATE_TITLE_MUST_NOT_APPLY',
        },
      })).toBe('LOCAL_LATE')
      expect(takeLateInitialUserMessage()).toBe('LOCAL_LATE')
      expect(takeLateInitialUserMessage()).toBeUndefined()
      expect(takeInitialUserMessage()).toBeUndefined()
      await expect(pollLateSessionStartResponses()).resolves.toEqual({
        messages: [], initialUserMessage: undefined,
      })
    }, ownerA)
  })

  test.each(['startup', 'resume', 'clear', 'compact', 'fork'] as const)('process aggregates %s source, plain stdout, title, initial and reload', async source => {
    clearRegisteredHooks()
    const inputs: Record<string, unknown>[] = []
    const owner = {}
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      registerHookCallbacks({ SessionStart: [{ hooks: [
        { type: 'callback', callback: async input => {
          inputs.push(input as unknown as Record<string, unknown>)
          return { hookSpecificOutput: {
            hookEventName: 'SessionStart', additionalContext: `CONTEXT_${source}`,
            initialUserMessage: `INITIAL_${source}`, sessionTitle: `TITLE_${source}`,
            reloadSkills: true, watchPaths: [home],
          } }
        } },
        { type: 'command', command: `printf PLAIN_${source}` },
      ] }] })
      const messages = await processSessionStartHooks(source, {
        sessionId: `session-${source}`, model: 'claude-sonnet-4-5',
        resumedMessages: resumed(false),
      })
      expect(JSON.stringify(messages)).toContain(`CONTEXT_${source}`)
      expect(JSON.stringify(messages)).toContain(`PLAIN_${source}`)
      expect(takeInitialUserMessage()).toBe(`INITIAL_${source}`)
      expect(takeInitialUserMessage()).toBeUndefined()
      expect(takeSessionStartReloadSkills()).toBe(true)
      expect(getWatchedPathsForTesting()).toEqual([home])
      const allowsTitle = source === 'startup' || source === 'resume' || source === 'fork'
      expect(getCurrentSessionTitle(`session-${source}`)).toBe(allowsTitle ? `TITLE_${source}` : undefined)
      expect(inputs[0]!.source).toBe(source)
      if (source === 'resume' || source === 'fork') {
        expect(inputs[0]).toMatchObject({
          seconds_since_last_response: expect.any(Number), context_tokens: 120,
          prompt_cache_likely_expired: expect.any(Boolean), estimated_cache_write_usd: expect.any(Number),
        })
      }
      resetFileChangedWatcherForTesting()
    }, owner)
    finalizeQueryScope(owner)
  })

  test('watchPaths are absolute and the complete watcher state is owner scoped', async () => {
    const pathA = join(home, 'a.env')
    const pathB = join(home, 'b.env')
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      updateWatchPaths([pathA, 'relative-must-not-register'])
      expect(getWatchedPathsForTesting()).toEqual([pathA])
    }, ownerA)
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      updateWatchPaths([pathB])
      expect(getWatchedPathsForTesting()).toEqual([pathB])
    }, ownerB)
    await runWithParentSnapshot(undefined, async () => {
      expect(getWatchedPathsForTesting()).toEqual([pathA])
      resetFileChangedWatcherForTesting()
    }, ownerA)
    await runWithParentSnapshot(undefined, async () => {
      expect(getWatchedPathsForTesting()).toEqual([pathB])
    }, ownerB)
  })
})
