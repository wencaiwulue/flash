import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TaskState } from '../src/tasks/types.ts'
import type { ToolUseContext } from '../src/Tool.ts'
import type { HookInput } from '../src/entrypoints/agentSdkTypes.ts'
import { toArray } from '../src/utils/generators.ts'
import type { CronScheduler } from '../src/utils/cronScheduler.ts'

const schedulers = new Set<CronScheduler>()
const temporaryDirectories = new Set<string>()
let executeStopHooks: typeof import('../src/utils/hooks.ts').executeStopHooks

beforeAll(async () => {
  Object.assign(globalThis, {
    MACRO: {
      VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
      VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
    },
  })
  ;({ executeStopHooks } = await import('../src/utils/hooks.ts'))
})

afterEach(async () => {
  for (const scheduler of schedulers) scheduler.stop()
  schedulers.clear()
  const { resetStateForTests } = await import('../src/bootstrap/state.ts')
  resetStateForTests()
  for (const directory of temporaryDirectories) await rm(directory, { recursive: true, force: true })
  temporaryDirectories.clear()
})

async function useTemporarySdkHome(prefix: string): Promise<() => void> {
  const home = await mkdtemp(join(tmpdir(), prefix))
  temporaryDirectories.add(home)
  const previous = {
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  }
  process.env.HOME = home
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const { setOriginalCwd, setProjectRoot } = await import('../src/bootstrap/state.ts')
  setOriginalCwd(home)
  setProjectRoot(home)
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function createGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

describe('WP2-D SubagentStart and Stop payloads', () => {
  test('re-injects start context only when the resumed transcript no longer contains it', async () => {
    const { createAttachmentMessage } = await import('../src/utils/attachments.ts')
    const { missingSubagentStartContexts } = await import('../src/tools/AgentTool/subagentStartContext.ts')
    const attachment = createAttachmentMessage({
      type: 'hook_additional_context', content: ['SECURITY'], hookName: 'SubagentStart',
      toolUseID: 'start-1', hookEvent: 'SubagentStart',
    })
    expect(missingSubagentStartContexts([attachment], ['SECURITY', 'NEW'])).toEqual(['NEW'])
    expect(missingSubagentStartContexts([], ['SECURITY'])).toEqual(['SECURITY'])
  })

  test('scalar start attachment content is normalized before deduplication', async () => {
    const { createAttachmentMessage } = await import('../src/utils/attachments.ts')
    const { missingSubagentStartContexts } = await import('../src/tools/AgentTool/subagentStartContext.ts')
    const attachment = createAttachmentMessage({
      type: 'hook_additional_context', content: ['SECURITY'], hookName: 'SubagentStart',
      toolUseID: 'start-scalar', hookEvent: 'SubagentStart',
    })
    const scalarAttachment = {
      ...attachment,
      attachment: { ...attachment.attachment, content: 'SECURITY' },
    } as unknown as typeof attachment
    expect(missingSubagentStartContexts([scalarAttachment], ['SECURITY'])).toEqual([])
  })

  test('stop payload maps pre-filtered crons without applying another owner predicate', async () => {
    const { buildStopHookPayload } = await import('../src/utils/hooks/stopHookPayload.ts')
    const shellRunning = {
      id: 'b-shell', type: 'local_bash', status: 'running',
      description: 'run tests', command: 'bun run test',
    } as TaskState
    const agentCompleted = {
      id: 'a-done', type: 'local_agent', status: 'completed',
      description: 'finished agent', agentType: 'Explore',
    } as TaskState
    const payload = buildStopHookPayload({
      tasks: [shellRunning, agentCompleted],
      crons: [
        { id: 'a', cron: '*/5 * * * *', prompt: 'A', recurring: true, ownerSessionId: 'parent' },
        { id: 'b', cron: '30 14 21 12 *', prompt: 'B', recurring: false, ownerSessionId: 'other' },
      ],
    })
    expect(payload).toEqual({
      background_tasks: [{ id: shellRunning.id, type: 'shell', status: 'running', description: shellRunning.description, command: shellRunning.command }],
      session_crons: [
        { id: 'a', schedule: '*/5 * * * *', recurring: true, prompt: 'A' },
        { id: 'b', schedule: '30 14 21 12 *', recurring: false, prompt: 'B' },
      ],
    })
  })

  test('stop payload clips text at 1000 characters with an exact remainder', async () => {
    const { buildStopHookPayload } = await import('../src/utils/hooks/stopHookPayload.ts')
    const long = 'x'.repeat(1001)
    const payload = buildStopHookPayload({
      tasks: [{ id: 'shell', type: 'local_bash', status: 'pending', description: long, command: long } as TaskState],
      crons: [{ id: 'cron', cron: '* * * * *', prompt: long, recurring: false, ownerSessionId: 'parent' }],
    })
    const clipped = `${'x'.repeat(1000)}… [+1 chars]`
    expect(payload.background_tasks[0]).toMatchObject({ description: clipped, command: clipped })
    expect(payload.session_crons[0]?.prompt).toBe(clipped)
  })

  test('stop task mapping keeps agent type local and accepts monitor server field variants', async () => {
    const { buildStopHookPayload } = await import('../src/utils/hooks/stopHookPayload.ts')
    const tasks = [
      { id: 'local', type: 'local_agent', status: 'running', description: 'local', agentType: 'Explore' },
      { id: 'remote', type: 'remote_agent', status: 'running', description: 'remote', agentType: 'Remote' },
      { id: 'team', type: 'in_process_teammate', status: 'running', description: 'team', selectedAgent: { agentType: 'TeamAgent' } },
      { id: 'monitor', type: 'monitor_mcp', status: 'pending', description: 'monitor', server: 'upstream-server', tool: 'upstream-tool' },
      { id: 'monitor-local', type: 'monitor_mcp', status: 'pending', description: 'monitor local', serverName: 'local-server', toolName: 'local-tool' },
    ] as TaskState[]
    const payload = buildStopHookPayload({ tasks, crons: [] })
    expect(payload.background_tasks).toEqual([
      { id: 'local', type: 'subagent', status: 'running', description: 'local', agent_type: 'Explore' },
      { id: 'remote', type: 'subagent', status: 'running', description: 'remote' },
      { id: 'team', type: 'subagent', status: 'running', description: 'team' },
      { id: 'monitor', type: 'monitor', status: 'pending', description: 'monitor', server: 'upstream-server', tool: 'upstream-tool' },
      { id: 'monitor-local', type: 'monitor', status: 'pending', description: 'monitor local', server: 'local-server', tool: 'local-tool' },
    ])
  })

  test('Stop and SubagentStop read running and pending work from the real parent AppState', async () => {
    const {
      addCronTask,
    } = await import('../src/utils/cronTasks.ts')
    const {
      addSessionCronTask,
      clearRegisteredHooks,
      getSessionId,
      registerHookCallbacks,
      setIsInteractive,
    } = await import('../src/bootstrap/state.ts')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const appState = getDefaultAppState()
    appState.tasks = {
      running: { id: 'running', type: 'local_bash', status: 'running', description: 'parent shell', command: 'sleep 30', isBackgrounded: true },
      pending: { id: 'pending', type: 'local_agent', status: 'pending', description: 'parent agent', agentType: 'Explore' },
      terminal: { id: 'terminal', type: 'local_agent', status: 'completed', description: 'done', agentType: 'Explore' },
      foreground: { id: 'foreground', type: 'local_bash', status: 'running', description: 'foreground', command: 'true', isBackgrounded: false },
    } as unknown as typeof appState.tasks
    const context = {
      abortController: new AbortController(),
      getAppState: () => appState,
      setAppState: (updater: (previous: typeof appState) => typeof appState) => Object.assign(appState, updater(appState)),
      options: { tools: [] },
    } as unknown as ToolUseContext
    const ownerSessionId = getSessionId()
    await addCronTask('*/5 * * * *', 'OWNER_CRON', true, false)
    addSessionCronTask({ id: 'legacy', cron: '* * * * *', prompt: 'LEGACY_CRON', createdAt: Date.now(), recurring: true })
    addSessionCronTask({ id: 'other', cron: '* * * * *', prompt: 'OTHER_CRON', createdAt: Date.now(), ownerSessionId: 'other' })
    const inputs: HookInput[] = []
    const release = registerHookCallbacks({
      Stop: [{ hooks: [{ type: 'callback', callback: async input => { inputs.push(input); return {} } }] }],
      SubagentStop: [{ hooks: [{ type: 'callback', callback: async input => { inputs.push(input); return {} } }] }],
    })
    try {
      await toArray(executeStopHooks('default', undefined, 1000, false, undefined, context, []))
      await toArray(executeStopHooks('default', undefined, 1000, false, 'agent-parent' as ToolUseContext['agentId'], context, [], 'Explore'))
    } finally {
      release()
    }
    expect(inputs).toHaveLength(2)
    for (const input of inputs) {
      expect(input).toMatchObject({
        background_tasks: [
          { id: 'running', type: 'shell', status: 'running', description: 'parent shell', command: 'sleep 30' },
          { id: 'pending', type: 'subagent', status: 'pending', description: 'parent agent', agent_type: 'Explore' },
        ],
        session_crons: [
          { schedule: '*/5 * * * *', recurring: true, prompt: 'OWNER_CRON' },
          { id: 'legacy', schedule: '* * * * *', recurring: true, prompt: 'LEGACY_CRON' },
        ],
      })
      expect(JSON.stringify(input)).not.toContain('OTHER_CRON')
    }
    expect(inputs[1]).toMatchObject({ hook_event_name: 'SubagentStop', agent_type: 'Explore' })
  })

  test('core Stop schemas preserve both background task and session cron arrays', async () => {
    const { StopHookInputSchema, SubagentStopHookInputSchema } = await import('../src/entrypoints/sdk/coreSchemas.ts')
    const background_tasks = [{ id: 'task', type: 'shell', status: 'running', description: 'work', command: 'sleep 1' }]
    const session_crons = [{ id: 'cron', schedule: '* * * * *', recurring: true, prompt: 'wake' }]
    const base = { session_id: 'session', transcript_path: '/tmp/session.jsonl', cwd: '/tmp', stop_hook_active: false }
    expect(StopHookInputSchema().parse({ ...base, hook_event_name: 'Stop' })).not.toHaveProperty('background_tasks')
    expect(SubagentStopHookInputSchema().parse({
      ...base, hook_event_name: 'SubagentStop', agent_id: 'agent', agent_transcript_path: '/tmp/agent.jsonl', agent_type: 'Explore',
    })).not.toHaveProperty('session_crons')
    expect(StopHookInputSchema().parse({ ...base, hook_event_name: 'Stop', background_tasks, session_crons })).toMatchObject({ background_tasks, session_crons })
    expect(SubagentStopHookInputSchema().parse({
      ...base, hook_event_name: 'SubagentStop', agent_id: 'agent', agent_transcript_path: '/tmp/agent.jsonl', agent_type: 'Explore', background_tasks, session_crons,
    })).toMatchObject({ background_tasks, session_crons })
  })

  test('REPL clear and resume keep host crons visible, schedulable, and deletable', async () => {
    const {
      addSessionCronTask,
      clearRegisteredHooks,
      getSessionCronTasks,
      getSessionId,
      regenerateSessionId,
      registerHookCallbacks,
      setIsInteractive,
      setScheduledTasksEnabled,
      switchSession,
    } = await import('../src/bootstrap/state.ts')
    const { addCronTask, listAllCronTasks } = await import('../src/utils/cronTasks.ts')
    const { createCronScheduler } = await import('../src/utils/cronScheduler.ts')
    const { asSessionId } = await import('../src/types/ids.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    setScheduledTasksEnabled(true)
    const id = await addCronTask('* * * * *', 'REPL_HOST_CRON', true, false)
    addSessionCronTask({ id: 'other', cron: '* * * * *', prompt: 'OTHER', createdAt: Date.now(), ownerSessionId: 'other' })
    const fired: string[] = []
    let now = Date.now()
    const scheduler = createCronScheduler({
      now: () => now,
      isLoading: () => false,
      onFire: prompt => fired.push(prompt),
    })
    schedulers.add(scheduler)
    scheduler.start()
    const deadline = Date.now() + 3000
    while (scheduler.getNextFireTime() === null && Date.now() < deadline) await Bun.sleep(20)

    const clearedSessionId = regenerateSessionId()
    expect(getSessionCronTasks(clearedSessionId).map(task => task.prompt)).toEqual(['REPL_HOST_CRON'])
    const stopInputs: HookInput[] = []
    const release = registerHookCallbacks({ Stop: [{ hooks: [{ type: 'callback', callback: async input => {
      stopInputs.push(input)
      return {}
    } }] }] })
    try {
      await toArray(executeStopHooks('default', undefined, 1000, false, undefined, undefined, []))
    } finally {
      release()
    }
    expect(stopInputs[0]).toMatchObject({ session_crons: [{ id, prompt: 'REPL_HOST_CRON' }] })
    now += 60_000
    const fireDeadline = Date.now() + 3000
    while (fired.length === 0 && Date.now() < fireDeadline) await Bun.sleep(20)
    expect(fired).toEqual(['REPL_HOST_CRON'])

    const resumedSessionId = asSessionId('repl-resumed-session')
    switchSession(resumedSessionId)
    expect((await listAllCronTasks()).filter(task => task.durable === false).map(task => task.prompt)).toEqual(['REPL_HOST_CRON'])
    const { CronDeleteTool } = await import('../src/tools/ScheduleCronTool/CronDeleteTool.ts')
    expect(await CronDeleteTool.validateInput({ id })).toEqual({ result: true })
    await CronDeleteTool.call({ id })
    expect(getSessionCronTasks(resumedSessionId)).toEqual([])
    expect(getSessionId()).toBe(resumedSessionId)
  }, 15_000)

  test('REPL graceful shutdown removes only its own runtime crons and preserves legacy records', async () => {
    const {
      addSessionCronTask,
      getSessionCronTasks,
      getSessionId,
      registerHookCallbacks,
    } = await import('../src/bootstrap/state.ts')
    const hostOwner = getSessionId()
    const release = registerHookCallbacks({ SessionEnd: [{ hooks: [{ type: 'callback', callback: async () => {
      const { CronCreateTool } = await import('../src/tools/ScheduleCronTool/CronCreateTool.ts')
      await expect(CronCreateTool.call({ cron: '* * * * *', prompt: 'HOST_LATE', recurring: true, durable: false })).rejects.toThrow('closing')
      return {}
    } }] }] })
    addSessionCronTask({ id: 'host', cron: '* * * * *', prompt: 'HOST', createdAt: Date.now(), ownerSessionId: hostOwner })
    addSessionCronTask({ id: 'other', cron: '* * * * *', prompt: 'OTHER', createdAt: Date.now(), ownerSessionId: 'other' })
    addSessionCronTask({ id: 'legacy', cron: '* * * * *', prompt: 'LEGACY', createdAt: Date.now() })
    const { gracefulShutdown, resetShutdownState } = await import('../src/utils/gracefulShutdown.ts')
    const { armSessionEndHooks } = await import('../src/utils/sessionStart.ts')
    armSessionEndHooks(false)
    const originalExit = process.exit
    process.exit = ((code?: number) => { throw new Error(`WP2_REPL_EXIT_${code}`) }) as typeof process.exit
    try {
      await expect(gracefulShutdown()).rejects.toThrow('WP2_REPL_EXIT_0')
    } finally {
      release()
      resetShutdownState()
      process.exit = originalExit
    }
    expect(getSessionCronTasks().map(task => task.id)).toEqual(['other', 'legacy'])
  })

  test('uninitialized nested query close preserves the parent query cron', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-nested-close-')
    const { getSessionCronTasks } = await import('../src/bootstrap/state.ts')
    const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
    let parent: ReturnType<typeof createSdkQuery> | undefined
    try {
      parent = createSdkQuery({
        prompt: (async function* () {})(),
        options: {
          tools: [], persistSession: false,
          hooks: {
            SessionStart: [{ hooks: [async () => {
              const { CronCreateTool } = await import('../src/tools/ScheduleCronTool/CronCreateTool.ts')
              await CronCreateTool.call({ cron: '* * * * *', prompt: 'PARENT_CRON', recurring: true, durable: false })
              const child = createSdkQuery({
                prompt: (async function* () {})(),
                options: { tools: [], persistSession: false },
              })
              await child.close()
              return {}
            }] }],
          },
        },
      })
      await parent.getSettings()
      expect(getSessionCronTasks().map(task => task.prompt)).toEqual(['PARENT_CRON'])
    } finally {
      if (parent) await parent.close().catch(() => {})
      restoreHome()
    }
  }, 15_000)

  test('concurrent queries resumed with the same session ID isolate Stop, CronList, close, and schedulers', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-shared-resume-')
    const { getSessionCronTasks } = await import('../src/bootstrap/state.ts')
    const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
    const { createCronScheduler } = await import('../src/utils/cronScheduler.ts')
    const { listAllCronTasks } = await import('../src/utils/cronTasks.ts')
    const queries: Array<ReturnType<typeof createSdkQuery>> = []
    const bothCreated = createGate()
    const listed: Record<string, string[]> = {}
    const stopped: Record<string, string[]> = {}
    const fired: string[] = []
    let created = 0
    let now = Date.now()
    try {
      for (const name of ['A', 'B']) {
        const query = createSdkQuery({
          prompt: (async function* () {})(),
          session: { id: 'shared-resumed-session' },
          options: {
            tools: [], persistSession: false,
            hooks: {
              SessionStart: [{ hooks: [async () => {
                const { CronCreateTool } = await import('../src/tools/ScheduleCronTool/CronCreateTool.ts')
                await CronCreateTool.call({ cron: '* * * * *', prompt: `${name}_CRON`, recurring: true, durable: false })
                created++
                if (created === 2) bothCreated.release()
                await bothCreated.promise
                listed[name] = (await listAllCronTasks())
                  .filter(task => task.durable === false).map(task => task.prompt)
                await toArray(executeStopHooks('default', undefined, 1000, false, undefined, undefined, []))
                const scheduler = createCronScheduler({
                  now: () => now,
                  isLoading: () => false,
                  onFire: prompt => fired.push(prompt),
                })
                schedulers.add(scheduler)
                scheduler.start()
                return {}
              }] }],
              Stop: [{ hooks: [async input => {
                const value = input as unknown as { session_crons?: Array<{ prompt: string }> }
                stopped[name] = value.session_crons?.map(cron => cron.prompt) ?? []
                return {}
              }] }],
            },
          },
        })
        queries.push(query)
      }
      await Promise.all(queries.map(query => query.getSettings()))
      let deadline = Date.now() + 3000
      while ([...schedulers].some(scheduler => scheduler.getNextFireTime() === null) && Date.now() < deadline) {
        await Bun.sleep(20)
      }
      await queries[0]!.close()
      expect(getSessionCronTasks().map(task => task.prompt)).toEqual(['B_CRON'])
      expect(listed).toEqual({ A: ['A_CRON'], B: ['B_CRON'] })
      expect(stopped).toEqual({ A: ['A_CRON'], B: ['B_CRON'] })
      now += 60_000
      deadline = Date.now() + 3000
      while (fired.length === 0 && Date.now() < deadline) await Bun.sleep(20)
      expect(fired).toEqual(['B_CRON'])
    } finally {
      for (const query of queries) await query.close().catch(() => {})
      restoreHome()
    }
  }, 15_000)

  test('closing keeps existing crons auditable while blocking scheduler and late CronCreate', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-closing-window-')
    const { getSessionCronTasks } = await import('../src/bootstrap/state.ts')
    const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
    const { createCronScheduler } = await import('../src/utils/cronScheduler.ts')
    const entered = createGate()
    const allowReturn = createGate()
    const fired: string[] = []
    const audited: string[][] = []
    let lateRejected = false
    let now = Date.now()
    let query: ReturnType<typeof createSdkQuery> | undefined
    try {
      query = createSdkQuery({
        prompt: (async function* () {})(),
        options: {
          tools: [], persistSession: false,
          hooks: {
            SessionStart: [{ hooks: [async () => {
              const { CronCreateTool } = await import('../src/tools/ScheduleCronTool/CronCreateTool.ts')
              await CronCreateTool.call({ cron: '* * * * *', prompt: 'EXISTING_CRON', recurring: true, durable: false })
              const scheduler = createCronScheduler({
                now: () => now,
                isLoading: () => false,
                onFire: prompt => fired.push(prompt),
              })
              schedulers.add(scheduler)
              scheduler.start()
              return {}
            }] }],
            SessionEnd: [{ hooks: [async () => {
              const { listAllCronTasks } = await import('../src/utils/cronTasks.ts')
              const { CronCreateTool } = await import('../src/tools/ScheduleCronTool/CronCreateTool.ts')
              audited.push((await listAllCronTasks()).filter(task => task.durable === false).map(task => task.prompt))
              try {
                await CronCreateTool.call({ cron: '* * * * *', prompt: 'LATE_CRON', recurring: true, durable: false })
              } catch {
                lateRejected = true
              }
              entered.release()
              await allowReturn.promise
              return {}
            }] }],
          },
        },
      })
      await query.getSettings()
      let deadline = Date.now() + 3000
      while ([...schedulers].some(scheduler => scheduler.getNextFireTime() === null) && Date.now() < deadline) {
        await Bun.sleep(20)
      }
      now += 60_000
      const closing = query.close()
      await entered.promise
      expect(audited).toEqual([['EXISTING_CRON']])
      expect(lateRejected).toBe(true)
      await Bun.sleep(1200)
      expect(fired).toEqual([])
      allowReturn.release()
      await closing
      expect(getSessionCronTasks()).toEqual([])
    } finally {
      allowReturn.release()
      if (query) await query.close().catch(() => {})
      restoreHome()
    }
  }, 15_000)

  test('non-cooperative SessionEnd callbacks cannot create crons after final cleanup', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-noncooperative-close-')
    const previousTimeout = process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS
    process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS = '50'
    const { getSessionCronTasks } = await import('../src/bootstrap/state.ts')
    const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
    const entered = createGate()
    const resumeCallback = createGate()
    const callbackDone = createGate()
    let createdAfterFinal = false
    let rejectedAfterFinal = false
    let query: ReturnType<typeof createSdkQuery> | undefined
    try {
      query = createSdkQuery({
        prompt: (async function* () {})(),
        options: {
          tools: [], persistSession: false,
          hooks: {
            SessionStart: [{ hooks: [async () => {
              const { CronCreateTool } = await import('../src/tools/ScheduleCronTool/CronCreateTool.ts')
              await CronCreateTool.call({ cron: '* * * * *', prompt: 'BEFORE_CLOSE', recurring: true, durable: false })
              return {}
            }] }],
            SessionEnd: [{ hooks: [async () => {
              entered.release()
              await resumeCallback.promise
              try {
                const { CronCreateTool } = await import('../src/tools/ScheduleCronTool/CronCreateTool.ts')
                await CronCreateTool.call({ cron: '* * * * *', prompt: 'AFTER_FINAL', recurring: true, durable: false })
                createdAfterFinal = true
              } catch {
                rejectedAfterFinal = true
              }
              callbackDone.release()
              return {}
            }] }],
          },
        },
      })
      await query.getSettings()
      const closing = query.close()
      await entered.promise
      await closing
      resumeCallback.release()
      await callbackDone.promise
      expect(createdAfterFinal).toBe(false)
      expect(rejectedAfterFinal).toBe(true)
      expect(getSessionCronTasks().map(task => task.prompt)).not.toContain('AFTER_FINAL')
    } finally {
      resumeCallback.release()
      if (query) await query.close().catch(() => {})
      if (previousTimeout === undefined) delete process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS
      else process.env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS = previousTimeout
      restoreHome()
    }
  }, 15_000)

  test('classic query close removes only its owner crons and the real scheduler keeps the surviving owner', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wp2-cron-owner-'))
    temporaryDirectories.add(home)
    const previousHome = process.env.HOME
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
    const previousApiKey = process.env.ANTHROPIC_API_KEY
    process.env.HOME = home
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
    process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
    const {
      addSessionCronTask,
      getSessionCronTasks,
      setOriginalCwd,
      setProjectRoot,
    } = await import('../src/bootstrap/state.ts')
    const { createSdkQuery } = await import('../src/utils/sdkQuery.ts')
    const { createCronScheduler } = await import('../src/utils/cronScheduler.ts')
    setOriginalCwd(home)
    setProjectRoot(home)
    const queries: Array<ReturnType<typeof createSdkQuery>> = []
    const fired: string[] = []
    let now = Date.now()
    try {
      for (const prompt of ['A', 'B']) {
        const query = createSdkQuery({
          prompt: (async function* () {})(),
          options: {
            tools: [], persistSession: false,
            hooks: {
              SessionStart: [
                {
                  hooks: [
                    async () => {
                      const { CronCreateTool } = await import('../src/tools/ScheduleCronTool/CronCreateTool.ts')
                      await CronCreateTool.call({
                        cron: '* * * * *', prompt: `${prompt}_CRON`, recurring: true, durable: false,
                      })
                      const scheduler = createCronScheduler({
                        now: () => now,
                        isLoading: () => false,
                        onFire: prompt => fired.push(prompt),
                      })
                      schedulers.add(scheduler)
                      scheduler.start()
                      return {}
                    },
                  ],
                },
              ],
              SessionEnd: [
                {
                  hooks: [
                    async () => {
                      const { CronCreateTool } = await import('../src/tools/ScheduleCronTool/CronCreateTool.ts')
                      await expect(CronCreateTool.call({
                        cron: '* * * * *', prompt: `${prompt}_LATE_CRON`, recurring: true, durable: false,
                      })).rejects.toThrow('closing')
                      return {}
                    },
                  ],
                },
              ],
            },
          },
        })
        queries.push(query)
        await query.getSettings()
      }
      addSessionCronTask({ id: 'legacy', cron: '* * * * *', prompt: 'LEGACY_CRON', createdAt: Date.now(), recurring: true })
      expect(getSessionCronTasks().map(task => [task.prompt, task.ownerSessionId])).toEqual([
        ['A_CRON', expect.any(String)],
        ['B_CRON', expect.any(String)],
        ['LEGACY_CRON', undefined],
      ])
      let deadline = Date.now() + 3000
      while ([...schedulers].some(scheduler => scheduler.getNextFireTime() === null) && Date.now() < deadline) {
        await Bun.sleep(20)
      }
      await queries[0]!.close()
      expect(getSessionCronTasks().map(task => task.prompt)).toEqual(['B_CRON', 'LEGACY_CRON'])

      now += 60_000
      deadline = Date.now() + 3000
      while (fired.length === 0 && Date.now() < deadline) await Bun.sleep(20)
      expect(fired).toEqual(['B_CRON'])
      await queries[1]!.close()
      expect(getSessionCronTasks().map(task => task.prompt)).toEqual(['LEGACY_CRON'])
    } finally {
      for (const query of queries) await query.close().catch(() => {})
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
      if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = previousApiKey
    }
  }, 15_000)

  test('real inProcessRunner deduplicates its second prompt and re-injects after compaction', async () => {
    const compactModule = await import('../src/services/compact/compact.ts')
    const requests: import('../src/types/message.ts').Message[][] = []
    let compactThreshold = Number.POSITIVE_INFINITY
    const { createAssistantMessage, createSystemMessage, createUserMessage } = await import('../src/utils/messages.ts')
    mock.module('../src/query.ts', () => ({
      query: async function* (params: { messages: import('../src/types/message.ts').Message[] }) {
        requests.push([...params.messages])
        yield createAssistantMessage({ content: `TEAMMATE_RESPONSE_${requests.length}` })
      },
    }))
    mock.module('../src/services/compact/autoCompact.ts', () => ({
      getAutoCompactThreshold: () => compactThreshold,
    }))
    mock.module('../src/services/compact/compact.ts', () => ({
      ...compactModule,
      compactConversation: async () => ({
        boundaryMarker: createSystemMessage('WP2_COMPACT_BOUNDARY', 'info'),
        summaryMessages: [createUserMessage({ content: 'WP2_COMPACT_SUMMARY' })],
        attachments: [], hookResults: [],
      }),
    }))
    const { runInProcessTeammate } = await import('../src/utils/swarm/inProcessRunner.ts')
    const {
      clearRegisteredHooks,
      registerHookCallbacks,
      setIsInteractive,
    } = await import('../src/bootstrap/state.ts')
    const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
    const { createFileStateCacheWithSizeLimit } = await import('../src/utils/fileStateCache.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    let startCalls = 0
    const release = registerHookCallbacks({
      SubagentStart: [{ hooks: [{ type: 'callback', callback: async () => {
        startCalls++
        return { hookSpecificOutput: {
          hookEventName: 'SubagentStart', additionalContext: 'TEAMMATE_START_CONTEXT',
        } }
      } }] }],
    })
    let appState = getDefaultAppState()
    const abortController = new AbortController()
    const identity = {
      agentId: 'worker@wp2-team', agentName: 'worker', teamName: 'wp2-team',
      parentSessionId: 'parent', planModeRequired: false,
    }
    const taskId = identity.agentId
    appState.tasks[taskId] = {
      id: taskId, type: 'in_process_teammate', status: 'running', description: 'WP2 teammate',
      toolUseId: 'tool', startTime: Date.now(), identity, prompt: 'FIRST_PROMPT',
      permissionMode: 'default', awaitingPlanApproval: false, pendingUserMessages: [],
      isIdle: false, shutdownRequested: false, lastReportedToolCount: 0, lastReportedTokenCount: 0,
    } as unknown as typeof appState.tasks[string]
    const setAppState = (updater: (previous: typeof appState) => typeof appState) => {
      appState = updater(appState)
    }
    const context = {
      abortController,
      getAppState: () => appState,
      setAppState,
      setAppStateForTasks: setAppState,
      readFileState: createFileStateCacheWithSizeLimit(100),
      messages: [],
      options: {
        tools: [], commands: [], debug: false, verbose: false,
        mainLoopModel: 'claude-sonnet-4-6', isNonInteractiveSession: true,
        thinkingConfig: { type: 'disabled' }, mcpClients: [], mcpResources: {},
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
    } as unknown as ToolUseContext
    const runner = runInProcessTeammate({
      identity, taskId, prompt: 'FIRST_PROMPT', description: 'WP2 teammate',
      teammateContext: { ...identity, isInProcess: true, abortController },
      toolUseContext: context, abortController,
      systemPrompt: 'WP2_TEAMMATE_SYSTEM', systemPromptMode: 'replace',
    })
    const waitFor = async (predicate: () => boolean) => {
      const deadline = Date.now() + 5000
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error('Timed out waiting for in-process runner')
        await Bun.sleep(10)
      }
    }
    try {
      await waitFor(() => requests.length === 1 &&
        (appState.tasks[taskId]?.type !== 'in_process_teammate' || appState.tasks[taskId].isIdle))
      setAppState(previous => {
        const task = previous.tasks[taskId]
        if (task?.type !== 'in_process_teammate') return previous
        return { ...previous, tasks: { ...previous.tasks, [taskId]: {
          ...task, isIdle: false, pendingUserMessages: ['SECOND_PROMPT'],
        } } }
      })
      await waitFor(() => requests.length === 2 &&
        (appState.tasks[taskId]?.type !== 'in_process_teammate' || appState.tasks[taskId].isIdle))
      compactThreshold = 0
      setAppState(previous => {
        const task = previous.tasks[taskId]
        if (task?.type !== 'in_process_teammate') return previous
        return { ...previous, tasks: { ...previous.tasks, [taskId]: {
          ...task, isIdle: false, pendingUserMessages: ['THIRD_PROMPT'],
        } } }
      })
      await waitFor(() => requests.length === 3 &&
        (appState.tasks[taskId]?.type !== 'in_process_teammate' || appState.tasks[taskId].isIdle))
      abortController.abort()
      const result = await runner
      expect(result.success).toBe(true)
      expect(startCalls).toBe(3)
      const startAttachments = requests.map(messages => messages.filter(message =>
        message.type === 'attachment' &&
        message.attachment.type === 'hook_additional_context' &&
        message.attachment.hookEvent === 'SubagentStart',
      ))
      expect(startAttachments.map(attachments => attachments.length)).toEqual([1, 1, 1])
      expect(startAttachments[1]?.[0]).toBe(startAttachments[0]?.[0])
      expect(startAttachments[2]?.[0]).not.toBe(startAttachments[0]?.[0])
      expect(JSON.stringify(requests[2])).toContain('WP2_COMPACT_SUMMARY')
    } finally {
      release()
      abortController.abort()
      await runner.catch(() => {})
    }
  }, 15_000)
})
