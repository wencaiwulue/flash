import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Message } from '../src/types/message.ts'
Object.assign(globalThis, { MACRO: {
  VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
  VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
} })
type ExecuteFileChangedHooks = typeof import('../src/utils/hooks.ts').executeFileChangedHooks
const hooksActual = await import('../src/utils/hooks.ts')
const executeFileChangedHooksActual = hooksActual.executeFileChangedHooks
let fileChangedExecutorOverride: ExecuteFileChangedHooks | undefined
mock.module('../src/utils/hooks.ts', () => ({
  ...hooksActual,
  executeFileChangedHooks: (...args: Parameters<ExecuteFileChangedHooks>) =>
    (fileChangedExecutorOverride ?? executeFileChangedHooksActual)(...args),
}))
const commandsActual = await import('../src/commands.ts')
const getCommandsActual = commandsActual.getCommands
const clearCommandsCacheActual = commandsActual.clearCommandsCache
type GetCommands = typeof commandsActual.getCommands
let getCommandsOverride: GetCommands | undefined
let getCommandsCalls = 0
let clearCommandsCacheCalls = 0
mock.module('../src/commands.ts', () => ({
  ...commandsActual,
  clearCommandsCache: () => {
    clearCommandsCacheCalls++
    clearCommandsCacheActual()
  },
  getCommands: ((...args: Parameters<GetCommands>) => {
    getCommandsCalls++
    return (getCommandsOverride ?? getCommandsActual)(...args)
  }) as GetCommands,
}))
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
  reloadSkillsAfterSessionStart,
} = await import('../src/utils/sessionStart.ts')
const {
  disposeFileChangedWatcher,
  getWatchedPathsForTesting,
  initializeFileChangedWatcher,
  onCwdChangedForHooks,
  resetFileChangedWatcherForTesting,
  setEnvHookNotifier,
  updateWatchPaths,
} = await import('../src/utils/hooks/fileChangedWatcher.ts')
const {
  finalizeQueryScope,
  getQueryScope,
  runWithParentSnapshot,
} = await import('../src/utils/sdkQueryScope.ts')
const { processSessionStartHooks } = await import('../src/utils/sessionStart.ts')
const { cacheSessionTitle, clearSessionMetadata, getCurrentSessionTitle } = await import('../src/utils/sessionStorage.ts')
const {
  clearAllAsyncHooks,
  getPendingAsyncHooks,
  registerPendingAsyncHook,
} = await import('../src/utils/hooks/AsyncHookRegistry.ts')
const {
  clearRegisteredHooks,
  getSessionId,
  hasUnknownModelCost,
  registerHookCallbacks,
  resetCostState,
} = await import('../src/bootstrap/state.ts')
const { clearSessionStartStateForTesting } = await import('../src/utils/sessionStart.ts')
type ShellCommand = import('../src/utils/ShellCommand.ts').ShellCommand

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
  fileChangedExecutorOverride = undefined
  getCommandsOverride = undefined
  getCommandsCalls = 0
  clearCommandsCacheCalls = 0
  clearAllAsyncHooks()
  resetCostState()
  clearRegisteredHooks()
  clearSessionStartStateForTesting()
  clearSessionMetadata()
  resetFileChangedWatcherForTesting()
})
afterEach(async () => {
  fileChangedExecutorOverride = undefined
  clearAllAsyncHooks()
  clearRegisteredHooks()
  clearSessionStartStateForTesting()
  clearSessionMetadata()
  await disposeFileChangedWatcher()
  for (const owner of [ownerA, ownerB]) {
    await runWithParentSnapshot(undefined, async () => {
      clearRegisteredHooks()
      clearSessionStartStateForTesting()
      await disposeFileChangedWatcher()
    }, owner)
  }
})
afterAll(async () => {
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

async function eventually(condition: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) return false
    await Bun.sleep(25)
  }
  return true
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function completedShell(stdout: string): ShellCommand {
  return {
    status: 'completed',
    result: Promise.resolve({ code: 0, stdout: '', stderr: '' }),
    taskOutput: {
      getStdout: async () => stdout,
      getStderr: () => '',
    },
    kill() {},
    cleanup() {},
  } as unknown as ShellCommand
}

function registerCompletedHook(
  processId: string,
  hookEvent: 'SessionStart' | 'UserPromptSubmit',
  response: Record<string, unknown>,
): void {
  registerPendingAsyncHook({
    processId,
    hookId: `hook-${processId}`,
    asyncResponse: { async: true },
    hookName: `${hookEvent}:Callback`,
    hookEvent,
    command: 'completed-test-hook',
    shellCommand: completedShell(`${JSON.stringify(response)}\n`),
  })
}

function fileChangedCommand(systemMessage: string) {
  return {
    type: 'command' as const,
    command: `printf '${JSON.stringify({ systemMessage })}'`,
  }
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

  test('unknown models omit cache cost without global state and invalid response history is empty', () => {
    const now = Date.parse('2026-12-19T00:06:00.000Z')
    expect(hasUnknownModelCost()).toBe(false)
    expect(deriveResumeCacheFields(resumed(false), 'unknown-private-model', now)).toEqual({
      seconds_since_last_response: 360,
      context_tokens: 120,
      prompt_cache_likely_expired: true,
    })
    expect(hasUnknownModelCost()).toBe(false)

    const withoutUsage = resumed(false) as unknown as Array<{
      timestamp: string
      message: { usage?: unknown }
    }>
    const usage = withoutUsage[0]!.message.usage
    delete withoutUsage[0]!.message.usage
    expect(deriveResumeCacheFields(withoutUsage as unknown as Message[], 'claude-sonnet-4-5', now)).toEqual({})
    withoutUsage[0]!.message.usage = usage
    withoutUsage[0]!.timestamp = 'not-a-timestamp'
    expect(deriveResumeCacheFields(withoutUsage as unknown as Message[], 'claude-sonnet-4-5', now)).toEqual({})
  })

  test.each(['constructor', '__proto__'])('prototype model key %s omits cache cost without global state', model => {
    const fields = deriveResumeCacheFields(
      resumed(false),
      model,
      Date.parse('2026-12-19T00:06:00.000Z'),
    )
    expect(Object.hasOwn(fields, 'estimated_cache_write_usd')).toBe(false)
    expect(fields).toEqual({
      seconds_since_last_response: 360,
      context_tokens: 120,
      prompt_cache_likely_expired: true,
    })
    expect(SessionStartHookInputSchema().safeParse({
      session_id: 's', transcript_path: '/tmp/s.jsonl', cwd: '/tmp',
      hook_event_name: 'SessionStart', source: 'resume', ...fields,
    }).success).toBe(true)
    expect(hasUnknownModelCost()).toBe(false)
  })

  test('resume cache derivation does not consult global model overrides', async () => {
    const settingsModule = await import('../src/utils/settings/settings.ts')
    const settingsSpy = spyOn(settingsModule, 'getInitialSettings').mockReturnValue({
      modelOverrides: { 'claude-sonnet-4-5': 'unknown-private-model' },
    })
    try {
      const fields = deriveResumeCacheFields(
        resumed(false),
        'unknown-private-model',
        Date.parse('2026-12-19T00:06:00.000Z'),
      )
      expect(fields.estimated_cache_write_usd).toBeUndefined()
      expect(settingsSpy).not.toHaveBeenCalled()
    } finally {
      settingsSpy.mockRestore()
    }
  })

  test('concurrent skill reloads share one in-flight command promise and result', async () => {
    const reloaded = [{ name: 'reloaded-skill' }] as unknown as Awaited<ReturnType<GetCommands>>
    const gate = deferred<Awaited<ReturnType<GetCommands>>>()
    getCommandsOverride = (() => gate.promise) as GetCommands
    captureLateSessionStartResponse({ hookSpecificOutput: {
      hookEventName: 'SessionStart', reloadSkills: true,
    } })

    const first = reloadSkillsAfterSessionStart(home)
    const second = reloadSkillsAfterSessionStart(home)
    expect(await eventually(() => getCommandsCalls === 1)).toBe(true)
    gate.resolve(reloaded)

    expect(await Promise.all([first, second])).toEqual([reloaded, reloaded])
    expect(second).toBe(first)
    expect(getCommandsCalls).toBe(1)
    expect(clearCommandsCacheCalls).toBe(1)
    expect(await reloadSkillsAfterSessionStart(home)).toBeUndefined()
    expect(getCommandsCalls).toBe(1)
  })

  test('failed shared skill reload rejects both callers and can retry without a new hook marker', async () => {
    const failure = new Error('RELOAD_FAILED')
    const firstAttempt = deferred<Awaited<ReturnType<GetCommands>>>()
    getCommandsOverride = (() => firstAttempt.promise) as GetCommands
    captureLateSessionStartResponse({ hookSpecificOutput: {
      hookEventName: 'SessionStart', reloadSkills: true,
    } })

    const first = reloadSkillsAfterSessionStart(home)
    const second = reloadSkillsAfterSessionStart(home)
    expect(await eventually(() => getCommandsCalls === 1)).toBe(true)
    firstAttempt.reject(failure)
    expect(await Promise.allSettled([first, second])).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ])

    const reloaded = [{ name: 'retried-skill' }] as unknown as Awaited<ReturnType<GetCommands>>
    getCommandsOverride = (() => Promise.resolve(reloaded)) as GetCommands
    expect(await reloadSkillsAfterSessionStart(home)).toBe(reloaded)
    expect(getCommandsCalls).toBe(2)
    expect(clearCommandsCacheCalls).toBe(2)
    expect(takeSessionStartReloadSkills()).toBe(false)
    expect(await reloadSkillsAfterSessionStart(home)).toBeUndefined()
    expect(getCommandsCalls).toBe(2)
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

  test('FileChanged without new watchPaths keeps a real dynamic watcher alive', async () => {
    const path = join(home, 'persistent.env')
    writeFileSync(path, 'initial')
    const notifications: string[] = []
    await runWithParentSnapshot(undefined, async () => {
      registerHookCallbacks({ FileChanged: [{ hooks: [fileChangedCommand('PERSISTENT_EVENT')] }] })
      initializeFileChangedWatcher(home)
      setEnvHookNotifier((text, isError) => {
        if (!isError) notifications.push(text)
      })
      updateWatchPaths([path])
      await Bun.sleep(300)

      writeFileSync(path, 'first')
      expect(await eventually(() => notifications.length >= 1)).toBe(true)
      const firstCount = notifications.length
      writeFileSync(path, 'second')
      const secondEventObserved = await eventually(() => notifications.length > firstCount, 2000)
      expect({ secondEventObserved, watched: getWatchedPathsForTesting() }).toEqual({
        secondEventObserved: true,
        watched: [path],
      })
    }, ownerA)
  })

  test('disposing watcher A leaves watcher B delivering real file events', async () => {
    const pathA = join(home, 'dispose-a.env')
    const pathB = join(home, 'dispose-b.env')
    writeFileSync(pathA, 'a')
    writeFileSync(pathB, 'b')
    const notificationsA: string[] = []
    const notificationsB: string[] = []
    await runWithParentSnapshot(undefined, async () => {
      registerHookCallbacks({ FileChanged: [{ hooks: [fileChangedCommand('A_EVENT')] }] })
      initializeFileChangedWatcher(home)
      setEnvHookNotifier(text => notificationsA.push(text))
      updateWatchPaths([pathA])
    }, ownerA)
    await runWithParentSnapshot(undefined, async () => {
      registerHookCallbacks({ FileChanged: [{ hooks: [fileChangedCommand('B_EVENT')] }] })
      initializeFileChangedWatcher(home)
      setEnvHookNotifier(text => notificationsB.push(text))
      updateWatchPaths([pathB])
    }, ownerB)
    await Bun.sleep(300)

    await runWithParentSnapshot(undefined, () => disposeFileChangedWatcher(), ownerA)
    writeFileSync(pathB, 'changed-after-a-dispose')
    expect(await eventually(() => notificationsB.includes('B_EVENT'))).toBe(true)
    expect(notificationsA).toEqual([])
    await runWithParentSnapshot(undefined, async () => {
      expect(getWatchedPathsForTesting()).toEqual([pathB])
    }, ownerB)
  })

  test('late async polling filters SessionStart and keeps other events pending per owner', async () => {
    for (const [owner, label] of [[ownerA, 'A'], [ownerB, 'B']] as const) {
      await runWithParentSnapshot(undefined, () => {
        registerCompletedHook(`session-${label}`, 'SessionStart', {
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            initialUserMessage: `LATE_${label}`,
            reloadSkills: true,
          },
        })
        registerCompletedHook(`other-${label}`, 'UserPromptSubmit', {
          systemMessage: `OTHER_${label}`,
        })
      }, owner)
    }

    const [resultA, resultB] = await Promise.all([
      runWithParentSnapshot(undefined, () => pollLateSessionStartResponses(), ownerA),
      runWithParentSnapshot(undefined, () => pollLateSessionStartResponses(), ownerB),
    ])
    expect(resultA.initialUserMessage).toBe('LATE_A')
    expect(resultB.initialUserMessage).toBe('LATE_B')
    expect(resultA.messages).toHaveLength(1)
    expect(resultB.messages).toHaveLength(1)
    for (const [owner, label] of [[ownerA, 'A'], [ownerB, 'B']] as const) {
      await runWithParentSnapshot(undefined, async () => {
        expect(getPendingAsyncHooks().map(hook => hook.processId)).toEqual([`other-${label}`])
        expect(takeSessionStartReloadSkills()).toBe(true)
        expect(takeLateInitialUserMessage()).toBeUndefined()
      }, owner)
    }
  })

  test('late SessionStart adds to Cwd paths', async () => {
    const cwdPath = join(home, 'cwd-existing.env')
    const latePath = join(home, 'session-late.env')
    for (const path of [cwdPath, latePath]) writeFileSync(path, path)
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      registerHookCallbacks({
        CwdChanged: [{ hooks: [async () => ({
          hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [cwdPath] },
        })] }],
      })
      await onCwdChangedForHooks(home, join(home, 'next'))
      expect(getWatchedPathsForTesting()).toEqual([cwdPath])

      captureLateSessionStartResponse({ hookSpecificOutput: {
        hookEventName: 'SessionStart', watchPaths: [latePath],
      } })
      expect(getWatchedPathsForTesting()).toEqual([cwdPath, latePath])
    }, ownerA)
  })

  test('a SessionStart overtaken by a real Cwd update adds paths and ordinary completion replaces', async () => {
    const cwdPath = join(home, 'cwd-overtaking.env')
    const sessionPath = join(home, 'session-overtaken-by-cwd.env')
    const replacementPath = join(home, 'ordinary-replacement.env')
    for (const path of [cwdPath, sessionPath, replacementPath]) writeFileSync(path, path)
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      const started = deferred()
      const release = deferred()
      let first = true
      let responsePath = sessionPath
      registerHookCallbacks({
        CwdChanged: [{ hooks: [async () => ({
          hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [cwdPath] },
        })] }],
        SessionStart: [{ hooks: [{
          type: 'callback',
          callback: async () => {
            if (first) {
              first = false
              started.resolve()
              await release.promise
            }
            return { hookSpecificOutput: {
              hookEventName: 'SessionStart', watchPaths: [responsePath],
            } }
          },
        }] }],
      })
      const processing = processSessionStartHooks('startup', { sessionId: 'overtaken-by-cwd' })
      await started.promise
      await onCwdChangedForHooks(home, join(home, 'cwd-next'))
      expect(getWatchedPathsForTesting()).toEqual([cwdPath])
      release.resolve()
      await processing
      expect(getWatchedPathsForTesting()).toEqual([cwdPath, sessionPath])

      responsePath = replacementPath
      await processSessionStartHooks('startup', { sessionId: 'ordinary-replacement' })
      expect(getWatchedPathsForTesting()).toEqual([replacementPath])
    }, ownerA)
  })

  test('ordinary SessionStart commits explicit empty watchPaths but preserves omission', async () => {
    const existingPath = join(home, 'session-existing-empty.env')
    writeFileSync(existingPath, 'existing')
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      updateWatchPaths([existingPath])
      let watchPaths: string[] | undefined = []
      registerHookCallbacks({ SessionStart: [{ hooks: [{
        type: 'callback',
        callback: async () => ({ hookSpecificOutput: {
          hookEventName: 'SessionStart', ...(watchPaths === undefined ? {} : { watchPaths }),
        } }),
      }] }] })
      await processSessionStartHooks('startup', { sessionId: 'ordinary-explicit-empty' })
      expect(getWatchedPathsForTesting()).toEqual([])

      updateWatchPaths([existingPath])
      watchPaths = undefined
      await processSessionStartHooks('startup', { sessionId: 'ordinary-omitted-watch-paths' })
      expect(getWatchedPathsForTesting()).toEqual([existingPath])

      captureLateSessionStartResponse({ hookSpecificOutput: {
        hookEventName: 'SessionStart', watchPaths: [],
      } })
      expect(getWatchedPathsForTesting()).toEqual([existingPath])
    }, ownerA)
  })

  test('an older SessionStart overtaken by a newer SessionStart adds instead of replacing', async () => {
    const olderPath = join(home, 'session-older.env')
    const newerPath = join(home, 'session-newer.env')
    for (const path of [olderPath, newerPath]) writeFileSync(path, path)
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      const started = deferred()
      const release = deferred()
      let calls = 0
      registerHookCallbacks({ SessionStart: [{ hooks: [{
        type: 'callback',
        callback: async () => {
          const call = ++calls
          if (call === 1) {
            started.resolve()
            await release.promise
          }
          return { hookSpecificOutput: {
            hookEventName: 'SessionStart', watchPaths: [call === 1 ? olderPath : newerPath],
          } }
        },
      }] }] })
      const older = processSessionStartHooks('startup', { sessionId: 'session-older' })
      await started.promise
      await processSessionStartHooks('startup', { sessionId: 'session-newer' })
      expect(getWatchedPathsForTesting()).toEqual([newerPath])
      release.resolve()
      await older
      expect(getWatchedPathsForTesting()).toEqual([newerPath, olderPath])
    }, ownerA)
  })

  test('concurrent initial, title, reload and watch aggregation is owner scoped', async () => {
    const pathA = join(home, 'concurrent-a.env')
    const pathB = join(home, 'concurrent-b.env')
    const aggregate = (owner: object, label: string, path: string) =>
      runWithParentSnapshot(undefined, async () => {
        initializeFileChangedWatcher(home)
        registerHookCallbacks({ SessionStart: [{ hooks: [{
          type: 'callback',
          callback: async () => ({ hookSpecificOutput: {
            hookEventName: 'SessionStart',
            initialUserMessage: `INITIAL_${label}`,
            sessionTitle: `TITLE_${label}`,
            reloadSkills: true,
            watchPaths: [path],
          } }),
        }] }] })
        await processSessionStartHooks('startup', { sessionId: `concurrent-${label}` })
        return {
          initial: takeInitialUserMessage(),
          reload: takeSessionStartReloadSkills(),
          title: getCurrentSessionTitle(`concurrent-${label}`),
          watched: getWatchedPathsForTesting(),
        }
      }, owner)
    const [resultA, resultB] = await Promise.all([
      aggregate(ownerA, 'A', pathA),
      aggregate(ownerB, 'B', pathB),
    ])
    expect(resultA).toEqual({ initial: 'INITIAL_A', reload: true, title: 'TITLE_A', watched: [pathA] })
    expect(resultB).toEqual({ initial: 'INITIAL_B', reload: true, title: 'TITLE_B', watched: [pathB] })
  })

  test('canonical sessionTitle wins over title in the same hook output', async () => {
    await runWithParentSnapshot(undefined, async () => {
      registerHookCallbacks({ SessionStart: [{ hooks: [{
        type: 'callback',
        callback: async () => ({ hookSpecificOutput: {
          hookEventName: 'SessionStart', sessionTitle: 'CANONICAL', title: 'ALIAS',
        } }),
      }] }] })
      await processSessionStartHooks('startup', { sessionId: 'canonical-same-output' })
      expect(getCurrentSessionTitle('canonical-same-output')).toBe('CANONICAL')
    }, ownerA)
  })

  test('later alias results cannot override an earlier canonical sessionTitle', async () => {
    await runWithParentSnapshot(undefined, async () => {
      const aliasGate = deferred()
      registerHookCallbacks({ SessionStart: [{ hooks: [
        {
          type: 'callback',
          callback: async () => ({ hookSpecificOutput: {
            hookEventName: 'SessionStart', sessionTitle: 'CANONICAL', reloadSkills: true,
          } }),
        },
        {
          type: 'callback',
          callback: async () => {
            await aliasGate.promise
            return { hookSpecificOutput: { hookEventName: 'SessionStart', title: 'LATER_ALIAS' } }
          },
        },
      ] }] })
      const processing = processSessionStartHooks('startup', { sessionId: 'canonical-across-results' })
      expect(await eventually(() => takeSessionStartReloadSkills())).toBe(true)
      aliasGate.resolve()
      await processing
      expect(getCurrentSessionTitle('canonical-across-results')).toBe('CANONICAL')
    }, ownerB)
  })

  test.each(['host', 'A', 'B'] as const)('a real aggregation failure after title cleans %s pending state', async label => {
    const owner = label === 'A' ? ownerA : label === 'B' ? ownerB : undefined
    const run = <T>(read: () => T | Promise<T>) => owner
      ? runWithParentSnapshot(undefined, read, owner)
      : read()
    await run(async () => {
      const sessionId = owner ? `failure-${label}` : getSessionId()
      const previousPath = join(home, `failure-${label}.env`)
      writeFileSync(previousPath, 'previous')
      initializeFileChangedWatcher(home)
      updateWatchPaths([previousPath])
      cacheSessionTitle(`EXISTING_${label}`)
      const failureGate = deferred()
      registerHookCallbacks({ SessionStart: [{ hooks: [
        {
          type: 'callback',
          callback: async () => ({ hookSpecificOutput: {
            hookEventName: 'SessionStart',
            initialUserMessage: `SENSITIVE_INITIAL_${label}`,
            sessionTitle: `SENSITIVE_TITLE_${label}`,
            reloadSkills: true,
          } }),
        },
        {
          type: 'callback',
          callback: async () => {
            await failureGate.promise
            return { hookSpecificOutput: {
              hookEventName: 'SessionStart', watchPaths: [null] as unknown as string[],
            } }
          },
        },
      ] }] })
      const processing = processSessionStartHooks('startup', { sessionId })
      expect(await eventually(() => takeSessionStartReloadSkills())).toBe(true)
      expect(await eventually(() => takeInitialUserMessage() === `SENSITIVE_INITIAL_${label}`)).toBe(true)
      failureGate.resolve()
      await expect(processing).rejects.toThrow()
      expect(getCurrentSessionTitle(sessionId)).toBe(`EXISTING_${label}`)
      expect(takeInitialUserMessage()).toBeUndefined()
      expect(takeLateInitialUserMessage()).toBeUndefined()
      expect(takeSessionStartReloadSkills()).toBe(false)
      expect(getWatchedPathsForTesting()).toEqual([])
    })
  })

  test.each(['CwdChanged', 'SessionStart'] as const)('a malformed SessionStart overtaken by %s preserves newer paths', async overtakenBy => {
    const previousPath = join(home, `failure-overtaken-previous-${overtakenBy}.env`)
    const newerPath = join(home, `failure-overtaken-newer-${overtakenBy}.env`)
    writeFileSync(previousPath, 'previous')
    writeFileSync(newerPath, 'newer')
    await runWithParentSnapshot(undefined, async () => {
      initializeFileChangedWatcher(home)
      updateWatchPaths([previousPath])
      const started = deferred()
      const release = deferred()
      let calls = 0
      registerHookCallbacks({
        CwdChanged: [{ hooks: [async () => ({
          hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [newerPath] },
        })] }],
        SessionStart: [{ hooks: [{
          type: 'callback',
          callback: async () => {
            if (++calls === 1) {
              started.resolve()
              await release.promise
              return { hookSpecificOutput: {
                hookEventName: 'SessionStart', watchPaths: [null] as unknown as string[],
              } }
            }
            return { hookSpecificOutput: {
              hookEventName: 'SessionStart', watchPaths: [newerPath],
            } }
          },
        }] }],
      })
      const older = processSessionStartHooks('startup', { sessionId: `malformed-older-${overtakenBy}` })
      try {
        await started.promise
        if (overtakenBy === 'CwdChanged') {
          await onCwdChangedForHooks(home, join(home, 'failure-overtaken-cwd-next'))
        } else {
          await processSessionStartHooks('startup', { sessionId: 'newer-valid-session' })
        }
        expect(getWatchedPathsForTesting()).toEqual([newerPath])
        release.resolve()
        await expect(older).rejects.toThrow()
        expect(getWatchedPathsForTesting()).toEqual([newerPath])
      } finally {
        release.resolve()
        await older.catch(() => {})
      }
    }, ownerA)
  })

  test.each(['restart', 'dispose'] as const)('late FileChanged rejection after %s does not notify a new generation', async action => {
    const firstPath = join(home, `late-${action}-first.env`)
    const nextPath = join(home, `late-${action}-next.env`)
    writeFileSync(firstPath, 'first')
    writeFileSync(nextPath, 'next')
    await runWithParentSnapshot(undefined, async () => {
      let started = false
      const pending = deferred<Awaited<ReturnType<ExecuteFileChangedHooks>>>()
      fileChangedExecutorOverride = () => {
        started = true
        return pending.promise
      }
      const oldNotifications: Array<{ text: string; isError: boolean }> = []
      const newNotifications: Array<{ text: string; isError: boolean }> = []
      initializeFileChangedWatcher(home)
      setEnvHookNotifier((text, isError) => oldNotifications.push({ text, isError }))
      updateWatchPaths([firstPath])
      await Bun.sleep(300)
      writeFileSync(firstPath, 'trigger')
      expect(await eventually(() => started)).toBe(true)

      if (action === 'restart') {
        updateWatchPaths([nextPath])
      } else {
        await disposeFileChangedWatcher(getQueryScope())
        initializeFileChangedWatcher(home)
        updateWatchPaths([nextPath])
      }
      setEnvHookNotifier((text, isError) => newNotifications.push({ text, isError }))
      pending.reject(new Error('STALE_REJECTION'))
      await Bun.sleep(25)
      expect(oldNotifications).toEqual([])
      expect(newNotifications).toEqual([])
    }, ownerA)
  })
})
