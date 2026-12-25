import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test'
import { existsSync } from 'node:fs'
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
let handleStopHooks: typeof import('../src/query/stopHooks.ts').handleStopHooks

beforeAll(async () => {
  Object.assign(globalThis, {
    MACRO: {
      VERSION: '1.0.0', BUILD_TIME: '', PACKAGE_URL: '', NATIVE_PACKAGE_URL: '',
      VERSION_CHANGELOG: '', FEEDBACK_CHANNEL: '', ISSUES_EXPLAINER: '',
    },
  })
  ;({ executeStopHooks } = await import('../src/utils/hooks.ts'))
  ;({ handleStopHooks } = await import('../src/query/stopHooks.ts'))
})

afterEach(async () => {
  for (const scheduler of schedulers) scheduler.stop()
  schedulers.clear()
  const { releaseSchedulerLock } = await import('../src/utils/cronTasksLock.ts')
  await releaseSchedulerLock()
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

async function createTaskToolContext(agentId = 'worker@wp2-task-team') {
  const { getDefaultAppState } = await import('../src/state/AppStateStore.ts')
  const { createFileStateCacheWithSizeLimit } = await import('../src/utils/fileStateCache.ts')
  let appState = getDefaultAppState()
  const setAppState = (updater: (previous: typeof appState) => typeof appState) => {
    appState = updater(appState)
  }
  const context = {
    abortController: new AbortController(),
    agentId: agentId as ToolUseContext['agentId'],
    agentType: 'teammate',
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
  return { context, setAppState, getAppState: () => appState }
}

async function createTeammate() {
  const { createTeammateContext } = await import('../src/utils/teammateContext.ts')
  return createTeammateContext({
    agentId: 'worker@wp2-task-team', agentName: 'worker', teamName: 'wp2-task-team',
    parentSessionId: 'parent', planModeRequired: false,
    abortController: new AbortController(),
  })
}

async function collectHandleStopHooks(context: ToolUseContext) {
  const { asSystemPrompt } = await import('../src/utils/systemPromptType.ts')
  const iterator = handleStopHooks(
    [], [], asSystemPrompt([]), {}, {}, context, 'agent:custom',
  )
  const messages: Array<import('../src/types/message.ts').Message> = []
  while (true) {
    const next = await iterator.next()
    if (next.done) return { messages, result: next.value }
    messages.push(next.value as import('../src/types/message.ts').Message)
  }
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
    const deadline = Date.now() + 10000
    while (scheduler.getNextFireTime() === null && Date.now() < deadline) await Bun.sleep(20)
    if (scheduler.getNextFireTime() === null) {
      const { readCronTasks } = await import('../src/utils/cronTasks.ts')
      throw new Error(`host cron startup failed: ${JSON.stringify({
        next: scheduler.getNextFireTime(),
        files: await readCronTasks(),
        sessions: getSessionCronTasks(),
      })}`)
    }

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
    now = scheduler.getNextFireTime()!
    const fireDeadline = Date.now() + 10000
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
  }, 30_000)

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
      let deadline = Date.now() + 10000
      while ([...schedulers].some(scheduler => scheduler.getNextFireTime() === null) && Date.now() < deadline) {
        await Bun.sleep(20)
      }
      await queries[0]!.close()
      expect(getSessionCronTasks().map(task => task.prompt)).toEqual(['B_CRON'])
      expect(listed).toEqual({ A: ['A_CRON'], B: ['B_CRON'] })
      expect(stopped).toEqual({ A: ['A_CRON'], B: ['B_CRON'] })
      now = Math.max(...[...schedulers].map(scheduler => scheduler.getNextFireTime() ?? 0))
      deadline = Date.now() + 10000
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
      let deadline = Date.now() + 10000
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
  }, 30_000)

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
      let deadline = Date.now() + 10000
      while ([...schedulers].some(scheduler => scheduler.getNextFireTime() === null) && Date.now() < deadline) {
        await Bun.sleep(20)
      }
      if ([...schedulers].some(scheduler => scheduler.getNextFireTime() === null)) {
        const { getCurrentCronOwnerKey } = await import('../src/utils/cronOwner.ts')
        const { getHookOwnerContext } = await import('../src/utils/hooks/hookOwnerContext.ts')
        throw new Error(`scheduler startup failed: ${JSON.stringify({
          next: [...schedulers].map(scheduler => scheduler.getNextFireTime()),
          owner: getCurrentCronOwnerKey(),
          hookOwner: getHookOwnerContext(),
          tasks: getSessionCronTasks(),
        })}`)
      }
      await queries[0]!.close()
      expect(getSessionCronTasks().map(task => task.prompt)).toEqual(['B_CRON', 'LEGACY_CRON'])

      now = Math.max(...[...schedulers].map(scheduler => scheduler.getNextFireTime() ?? 0))
      deadline = Date.now() + 10000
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
  }, 30_000)

  test('injects SubagentStart context once across resume teammate and compact: real runner', async () => {
    const compactModule = await import('../src/services/compact/compact.ts')
    const requests: import('../src/types/message.ts').Message[][] = []
    let compactThreshold = Number.POSITIVE_INFINITY
    const { createAssistantMessage, createCompactBoundaryMessage, createUserMessage } = await import('../src/utils/messages.ts')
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
        boundaryMarker: createCompactBoundaryMessage('auto', 1),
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

describe('WP2-D TaskCreated, TaskCompleted, and TeammateIdle decisions', () => {
  test('TaskCreate rolls back a blocked task and preserves the teammate agent identity', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-task-created-block-')
    const { clearRegisteredHooks, getSessionId, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    const { runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
    const { TaskCreateTool } = await import('../src/tools/TaskCreateTool/TaskCreateTool.ts')
    const { createTask, getTask } = await import('../src/utils/tasks.ts')
    const { getTranscriptPathForSession } = await import('../src/utils/sessionStorage.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const teammate = await createTeammate()
    const { context } = await createTaskToolContext('turn-local-agent@wp2-task-team')
    const previousTaskListId = process.env.CLAUDE_CODE_TASK_LIST_ID
    const otherTaskListId = 'wp2-other-task-list'
    await createTask(otherTaskListId, {
      subject: 'WP2_OTHER_LIST_TASK', description: 'must survive rollback', status: 'pending',
      owner: undefined, blocks: [], blockedBy: [],
    })
    const inputs: Array<Record<string, unknown>> = []
    const release = registerHookCallbacks({
      TaskCreated: [{ hooks: [{ type: 'callback', callback: async input => {
        inputs.push(input as unknown as Record<string, unknown>)
        process.env.CLAUDE_CODE_TASK_LIST_ID = otherTaskListId
        return { decision: 'block', reason: 'WP2_CREATED_BLOCK_REASON' }
      } }] }],
    })
    try {
      await runWithTeammateContext(teammate, () => expect(TaskCreateTool.call({
        subject: 'WP2_BLOCKED_TASK', description: 'blocked task',
      }, context)).rejects.toThrow('WP2_CREATED_BLOCK_REASON'))
      expect(inputs).toHaveLength(1)
      expect(inputs[0]).toMatchObject({
        hook_event_name: 'TaskCreated', agent_id: teammate.agentId,
        session_id: getSessionId(), transcript_path: getTranscriptPathForSession(getSessionId()),
        teammate_name: teammate.agentName, team_name: teammate.teamName,
      })
      expect(await getTask(teammate.teamName, String(inputs[0]?.task_id))).toBeNull()
      expect(await getTask(otherTaskListId, '1')).toMatchObject({ subject: 'WP2_OTHER_LIST_TASK' })
    } finally {
      release()
      if (previousTaskListId === undefined) delete process.env.CLAUDE_CODE_TASK_LIST_ID
      else process.env.CLAUDE_CODE_TASK_LIST_ID = previousTaskListId
      restoreHome()
    }
  })

  test('TaskCreate rolls back abort and post-hook finalization failure', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-task-created-finalize-')
    const { clearRegisteredHooks, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    const { runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
    const { TaskCreateTool } = await import('../src/tools/TaskCreateTool/TaskCreateTool.ts')
    const { getTask, getTaskListId, listTasks } = await import('../src/utils/tasks.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const teammate = await createTeammate()
    const inputs: Array<Record<string, unknown>> = []
    const release = registerHookCallbacks({
      TaskCreated: [{ hooks: [{ type: 'callback', callback: async input => {
        inputs.push(input as unknown as Record<string, unknown>)
        return {}
      } }] }],
    })
    try {
      const aborted = await createTaskToolContext('turn-local-agent@wp2-task-team')
      aborted.context.abortController.abort()
      await runWithTeammateContext(teammate, () => expect(TaskCreateTool.call({
        subject: 'WP2_ABORTED_TASK', description: 'aborted task',
      }, aborted.context)).rejects.toThrow('Task creation aborted'))
      expect(await runWithTeammateContext(teammate, () => listTasks(getTaskListId()))).toEqual([])

      const failed = await createTaskToolContext('turn-local-agent@wp2-task-team')
      failed.context.setAppState = () => { throw new Error('WP2_FINALIZE_FAILURE') }
      await runWithTeammateContext(teammate, () => expect(TaskCreateTool.call({
        subject: 'WP2_UNFINALIZED_TASK', description: 'unfinalized task',
      }, failed.context)).rejects.toThrow('WP2_FINALIZE_FAILURE'))
      const input = inputs.find(value => value.task_subject === 'WP2_UNFINALIZED_TASK')
      expect(input).toBeDefined()
      expect(await runWithTeammateContext(teammate, () => getTask(
        getTaskListId(), String(input?.task_id),
      ))).toBeNull()
    } finally {
      release()
      restoreHome()
    }
  })

  test('TaskCreate abort rollback preserves a version claimed during the hook', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-task-created-claim-abort-')
    const { clearRegisteredHooks, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    const { runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
    const { TaskCreateTool } = await import('../src/tools/TaskCreateTool/TaskCreateTool.ts')
    const { claimTask, getTask, getTaskListId } = await import('../src/utils/tasks.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const teammate = await createTeammate()
    const { context } = await createTaskToolContext('turn-local-agent@wp2-task-team')
    const taskListId = await runWithTeammateContext(teammate, () => getTaskListId())
    const enteredHook = createGate()
    const finishHook = createGate()
    let taskId = ''
    const release = registerHookCallbacks({
      TaskCreated: [{ hooks: [{ type: 'callback', callback: async input => {
        taskId = String((input as unknown as Record<string, unknown>).task_id)
        enteredHook.release()
        await finishHook.promise
        return {}
      } }] }],
    })
    try {
      const creating = runWithTeammateContext(teammate, () => TaskCreateTool.call({
        subject: 'WP2_CLAIM_ABORT_TASK', description: 'claimed before creator aborts',
      }, context))
      await enteredHook.promise
      expect(await claimTask(taskListId, taskId, 'worker-b')).toMatchObject({
        success: true,
        task: { id: taskId, owner: 'worker-b', status: 'pending' },
      })
      context.abortController.abort()
      finishHook.release()
      await expect(creating).rejects.toThrow('Task creation aborted')
      expect(await getTask(taskListId, taskId)).toMatchObject({
        id: taskId, subject: 'WP2_CLAIM_ABORT_TASK', owner: 'worker-b', status: 'pending',
      })
    } finally {
      finishHook.release()
      release()
      restoreHome()
    }
  })

  test('TaskCreate abort rollback preserves a task after claim and release', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-task-created-claim-release-abort-')
    const { clearRegisteredHooks, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    const { runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
    const { TaskCreateTool } = await import('../src/tools/TaskCreateTool/TaskCreateTool.ts')
    const { claimTask, getTask, getTaskListId, unassignTeammateTasks } = await import('../src/utils/tasks.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const teammate = await createTeammate()
    const { context } = await createTaskToolContext('turn-local-agent@wp2-task-team')
    const taskListId = await runWithTeammateContext(teammate, () => getTaskListId())
    const enteredHook = createGate()
    const finishHook = createGate()
    let taskId = ''
    const release = registerHookCallbacks({
      TaskCreated: [{ hooks: [{ type: 'callback', callback: async input => {
        taskId = String((input as unknown as Record<string, unknown>).task_id)
        enteredHook.release()
        await finishHook.promise
        return {}
      } }] }],
    })
    try {
      const creating = runWithTeammateContext(teammate, () => TaskCreateTool.call({
        subject: 'WP2_CLAIM_RELEASE_ABORT_TASK', description: 'claimed and released before creator aborts',
      }, context))
      await enteredHook.promise
      expect(await claimTask(taskListId, taskId, 'worker-b')).toMatchObject({
        success: true,
        task: { id: taskId, owner: 'worker-b', status: 'pending' },
      })
      await unassignTeammateTasks(taskListId, 'worker-b', 'Worker B', 'terminated')
      const releasedTask = await getTask(taskListId, taskId)
      expect(releasedTask).toMatchObject({ id: taskId, status: 'pending' })
      expect(releasedTask?.owner).toBeUndefined()
      context.abortController.abort()
      finishHook.release()
      await expect(creating).rejects.toThrow('Task creation aborted')
      const retainedTask = await getTask(taskListId, taskId)
      expect(retainedTask).toMatchObject({
        id: taskId, subject: 'WP2_CLAIM_RELEASE_ABORT_TASK', status: 'pending',
      })
      expect(retainedTask?.owner).toBeUndefined()
    } finally {
      finishHook.release()
      release()
      restoreHome()
    }
  })

  test.each(['abort', 'block'] as const)('TaskCreate %s rollback preserves a task through revision CAS after claim and unassign in the hook', async outcome => {
    const restoreHome = await useTemporarySdkHome(`wp2-task-created-hook-aba-${outcome}-`)
    const { clearRegisteredHooks, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    const { runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
    const tasks = await import('../src/utils/tasks.ts')
    const enteredHook = createGate()
    const finishHook = createGate()
    const { TaskCreateTool } = await import('../src/tools/TaskCreateTool/TaskCreateTool.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const teammate = await createTeammate()
    const { context } = await createTaskToolContext('turn-local-agent@wp2-task-team')
    const taskListId = await runWithTeammateContext(teammate, () => tasks.getTaskListId())
    const release = registerHookCallbacks({
      TaskCreated: [{ hooks: [{ type: 'callback', callback: async () => {
        enteredHook.release()
        await finishHook.promise
        return outcome === 'block'
          ? { decision: 'block', reason: 'WP2_HOOK_CLAIM_UNASSIGN_BLOCK' }
          : {}
      } }] }],
    })
    try {
      const creating = runWithTeammateContext(teammate, () => TaskCreateTool.call({
        subject: 'WP2_HOOK_CLAIM_UNASSIGN_TASK', description: 'claimed and unassigned while the creation hook is running',
      }, context))
      await enteredHook.promise
      expect(await tasks.claimTask(taskListId, '1', 'worker-b')).toMatchObject({
        success: true,
        task: { id: '1', owner: 'worker-b', status: 'pending' },
      })
      await tasks.unassignTeammateTasks(taskListId, 'worker-b', 'Worker B', 'terminated')
      const releasedTask = await tasks.getTask(taskListId, '1')
      expect(releasedTask).toMatchObject({ id: '1', status: 'pending', revision: 2 })
      expect(releasedTask?.owner).toBeUndefined()
      if (outcome === 'abort') context.abortController.abort()
      finishHook.release()
      await expect(creating).rejects.toThrow(
        outcome === 'abort' ? 'Task creation aborted' : 'WP2_HOOK_CLAIM_UNASSIGN_BLOCK',
      )
      const retainedTask = await tasks.getTask(taskListId, '1')
      expect(retainedTask).toMatchObject({
        id: '1', subject: 'WP2_HOOK_CLAIM_UNASSIGN_TASK', status: 'pending', revision: 2,
      })
      expect(retainedTask?.owner).toBeUndefined()
    } finally {
      finishHook.release()
      release()
      restoreHome()
    }
  })

  test('TaskCreate retains a task after an ordinary non-blocking hook failure', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-task-created-nonblock-')
    const { clearRegisteredHooks, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    const { runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
    const { TaskCreateTool } = await import('../src/tools/TaskCreateTool/TaskCreateTool.ts')
    const { getTask, getTaskListId } = await import('../src/utils/tasks.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const teammate = await createTeammate()
    const { context } = await createTaskToolContext('turn-local-agent@wp2-task-team')
    let taskId = ''
    const release = registerHookCallbacks({
      TaskCreated: [{ hooks: [{ type: 'callback', callback: async input => {
        taskId = String((input as unknown as Record<string, unknown>).task_id)
        throw new Error('WP2_CREATED_NON_BLOCKING')
      } }] }],
    })
    try {
      const result = await runWithTeammateContext(teammate, () => TaskCreateTool.call({
        subject: 'WP2_NONBLOCKING_TASK', description: 'retained task',
      }, context))
      expect(result.data.task.id).toBe(taskId)
      expect(await runWithTeammateContext(teammate, () => getTask(
        getTaskListId(), taskId,
      ))).toMatchObject({ id: taskId, status: 'pending' })
    } finally {
      release()
      restoreHome()
    }
  })

  test('TaskUpdate blocks completion without continue:false blocking it', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-task-completed-tool-')
    const { clearRegisteredHooks, getSessionId, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    const { runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
    const { TaskUpdateTool } = await import('../src/tools/TaskUpdateTool/TaskUpdateTool.ts')
    const { createTask, getTask, getTaskListId } = await import('../src/utils/tasks.ts')
    const { getTranscriptPathForSession } = await import('../src/utils/sessionStorage.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const teammate = await createTeammate()
    const { context } = await createTaskToolContext('turn-local-agent@wp2-task-team')
    const taskListId = teammate.teamName
    const taskId = await runWithTeammateContext(teammate, () => createTask(getTaskListId(), {
      subject: 'WP2_COMPLETION_TASK', description: 'completion task', status: 'in_progress',
      owner: teammate.agentName, blocks: [], blockedBy: [],
    }))
    const inputs: Array<Record<string, unknown>> = []
    const release = registerHookCallbacks({
      TaskCompleted: [{ hooks: [{ type: 'callback', callback: async input => {
        inputs.push(input as unknown as Record<string, unknown>)
        return inputs.length === 1
          ? { decision: 'block', reason: 'WP2_COMPLETED_BLOCK_REASON' }
          : { continue: false, stopReason: 'WP2_TOOL_IGNORES_CONTINUE' }
      } }] }],
    })
    try {
      const blocked = await runWithTeammateContext(teammate, () => TaskUpdateTool.call({
        taskId, status: 'completed',
      }, context))
      expect(blocked.data).toMatchObject({ success: false, error: expect.stringContaining('WP2_COMPLETED_BLOCK_REASON') })
      expect(await getTask(taskListId, taskId)).toMatchObject({ status: 'in_progress' })
      const continued = await runWithTeammateContext(teammate, () => TaskUpdateTool.call({
        taskId, status: 'completed',
      }, context))
      expect(continued.data.success).toBe(true)
      expect(await getTask(taskListId, taskId)).toMatchObject({ status: 'completed' })
      expect(inputs).toHaveLength(2)
      for (const input of inputs) {
        expect(input).toMatchObject({
          hook_event_name: 'TaskCompleted', agent_id: teammate.agentId,
          session_id: getSessionId(), transcript_path: getTranscriptPathForSession(getSessionId()),
        })
      }
    } finally {
      release()
      restoreHome()
    }
  })

  test('dynamic process teammates preserve stable identity for all task and idle hooks', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-dynamic-teammate-hooks-')
    const { clearRegisteredHooks, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    const {
      executeTaskCompletedHooks,
      executeTaskCreatedHooks,
      executeTeammateIdleHooks,
    } = await import('../src/utils/hooks.ts')
    const { clearDynamicTeamContext, setDynamicTeamContext } = await import('../src/utils/teammate.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const { context } = await createTaskToolContext()
    context.agentId = undefined
    const inputs: Array<Record<string, unknown>> = []
    const capture = async (input: HookInput) => {
      inputs.push(input as unknown as Record<string, unknown>)
      return {}
    }
    const release = registerHookCallbacks({
      TaskCreated: [{ hooks: [{ type: 'callback', callback: capture }] }],
      TaskCompleted: [{ hooks: [{ type: 'callback', callback: capture }] }],
      TeammateIdle: [{ hooks: [{ type: 'callback', callback: capture }] }],
    })
    setDynamicTeamContext({
      agentId: 'process-worker@wp2-task-team', agentName: 'process-worker',
      teamName: 'wp2-task-team', planModeRequired: false,
    })
    try {
      await toArray(executeTaskCreatedHooks(
        '1', 'DYNAMIC_CREATED', 'dynamic process teammate',
        'process-worker', 'wp2-task-team', undefined, undefined, 1000, context,
      ))
      await toArray(executeTaskCompletedHooks(
        '1', 'DYNAMIC_COMPLETED', 'dynamic process teammate',
        'process-worker', 'wp2-task-team', undefined, undefined, 1000, context,
      ))
      await toArray(executeTeammateIdleHooks(
        'process-worker', 'wp2-task-team', undefined, undefined, 1000, context,
      ))
      expect(inputs.map(input => [input.hook_event_name, input.agent_id])).toEqual([
        ['TaskCreated', 'process-worker@wp2-task-team'],
        ['TaskCompleted', 'process-worker@wp2-task-team'],
        ['TeammateIdle', 'process-worker@wp2-task-team'],
      ])
    } finally {
      clearDynamicTeamContext()
      release()
      restoreHome()
    }
  })

  test('continue:false overrides TaskCompleted block without duplicating feedback', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-task-stop-priority-')
    const { clearRegisteredHooks, getSessionId, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    const { runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
    const { createTask, getTask, getTaskListId } = await import('../src/utils/tasks.ts')
    const { getTranscriptPathForSession } = await import('../src/utils/sessionStorage.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const teammate = await createTeammate()
    const { context } = await createTaskToolContext('turn-local-agent@wp2-task-team')
    const taskListId = teammate.teamName
    const taskId = await runWithTeammateContext(teammate, () => createTask(getTaskListId(), {
      subject: 'WP2_STOP_TASK', description: 'stop task', status: 'in_progress',
      owner: teammate.agentName, blocks: [], blockedBy: [],
    }))
    const idleInputs: Array<Record<string, unknown>> = []
    const release = registerHookCallbacks({
      TaskCompleted: [{ hooks: [{ type: 'callback', callback: async () => ({
        decision: 'block', reason: 'WP2_STOP_COMPLETED_BLOCK',
      }) }] }],
      TeammateIdle: [{ hooks: [{ type: 'callback', callback: async input => {
        idleInputs.push(input as unknown as Record<string, unknown>)
        return { continue: false, stopReason: 'WP2_IDLE_CONTINUE_FALSE' }
      } }] }],
    })
    try {
      const { messages, result } = await runWithTeammateContext(teammate, () => collectHandleStopHooks(context))
      expect(result).toEqual({ blockingErrors: [], preventContinuation: true })
      expect(messages.filter(message => message.type === 'user' &&
        JSON.stringify(message).includes('WP2_STOP_COMPLETED_BLOCK'))).toHaveLength(1)
      expect(await getTask(taskListId, taskId)).toMatchObject({ status: 'in_progress' })
      expect(idleInputs).toHaveLength(1)
      expect(idleInputs[0]).toMatchObject({
        hook_event_name: 'TeammateIdle', agent_id: teammate.agentId,
        session_id: getSessionId(), transcript_path: getTranscriptPathForSession(getSessionId()),
      })
    } finally {
      release()
      restoreHome()
    }
  })

  test('TeammateIdle block returns feedback and prevents idle', async () => {
    const restoreHome = await useTemporarySdkHome('wp2-teammate-idle-block-')
    const { clearRegisteredHooks, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
    const { runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
    clearRegisteredHooks()
    setIsInteractive(false)
    const teammate = await createTeammate()
    const { context } = await createTaskToolContext('turn-local-agent@wp2-task-team')
    const release = registerHookCallbacks({
      TeammateIdle: [{ hooks: [{ type: 'callback', callback: async () => ({
        decision: 'block', reason: 'WP2_IDLE_BLOCK_FEEDBACK',
      }) }] }],
    })
    try {
      const { result } = await runWithTeammateContext(teammate, () => collectHandleStopHooks(context))
      expect(result.preventContinuation).toBe(false)
      expect(result.blockingErrors).toHaveLength(1)
      expect(JSON.stringify(result.blockingErrors)).toContain('WP2_IDLE_BLOCK_FEEDBACK')
    } finally {
      release()
      restoreHome()
    }
  })

  test('submits TeammateIdle decisions in real runner', async () => {
    const { createAssistantMessage } = await import('../src/utils/messages.ts')
    let active: {
      mode: 'block' | 'override'
      assistantCount: number
      firstBlocked?: ReturnType<typeof createGate>
      continueRound?: ReturnType<typeof createGate>
    } = { mode: 'block', assistantCount: 0 }
    mock.module('../src/services/compact/autoCompact.ts', () => ({
      getAutoCompactThreshold: () => Number.POSITIVE_INFINITY,
    }))
    mock.module('../src/query.ts', () => ({
      query: async function* (params: {
        messages: import('../src/types/message.ts').Message[]
        systemPrompt: import('../src/utils/systemPromptType.ts').SystemPrompt
        userContext: Record<string, string>
        systemContext: Record<string, string>
        toolUseContext: ToolUseContext
        querySource: import('../src/constants/querySource.ts').QuerySource
      }) {
        const conversation = [...params.messages]
        while (true) {
          active.assistantCount++
          const assistant = createAssistantMessage({
            content: `RUNNER_RESPONSE_${active.mode}_${active.assistantCount}`,
          })
          conversation.push(assistant)
          yield assistant
          const iterator = handleStopHooks(
            conversation, [assistant], params.systemPrompt,
            params.userContext, params.systemContext,
            params.toolUseContext, params.querySource,
          )
          let result: { blockingErrors: import('../src/types/message.ts').Message[]; preventContinuation: boolean } | undefined
          while (true) {
            const next = await iterator.next()
            if (next.done) {
              result = next.value
              break
            }
            conversation.push(next.value as import('../src/types/message.ts').Message)
            yield next.value
          }
          if (!result || result.preventContinuation || result.blockingErrors.length === 0) return
          if (active.mode === 'block' && active.assistantCount === 1) {
            active.firstBlocked?.release()
            await active.continueRound?.promise
          }
          if (active.assistantCount > 2) throw new Error('Runner did not recover from idle block')
        }
      },
    }))

    for (const mode of ['block', 'override'] as const) {
      const restoreHome = await useTemporarySdkHome(`wp2-runner-${mode}-`)
      const { clearRegisteredHooks, registerHookCallbacks, setIsInteractive } = await import('../src/bootstrap/state.ts')
      const { createTeammateContext, runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
      const { runInProcessTeammate } = await import('../src/utils/swarm/inProcessRunner.ts')
      const { createTask, getTask, getTaskListId } = await import('../src/utils/tasks.ts')
      clearRegisteredHooks()
      setIsInteractive(false)
      const abortController = new AbortController()
      const teammate = createTeammateContext({
        agentId: `worker-${mode}@wp2-task-team`, agentName: `worker-${mode}`,
        teamName: 'wp2-task-team', parentSessionId: 'parent', planModeRequired: false,
        abortController,
      })
      const { context, setAppState, getAppState } = await createTaskToolContext('turn-local-agent@wp2-task-team')
      context.abortController = abortController
      const taskListId = await runWithTeammateContext(teammate, () => getTaskListId())
      const taskId = await runWithTeammateContext(teammate, () => createTask(taskListId, {
        subject: `WP2_RUNNER_${mode}`, description: 'runner task', status: 'in_progress',
        owner: teammate.agentName, blocks: [], blockedBy: [],
      }))
      let taskCompletedCalls = 0
      let teammateIdleCalls = 0
      const agentIds: unknown[] = []
      const release = registerHookCallbacks({
        TaskCompleted: [{ hooks: [{ type: 'callback', callback: async input => {
          taskCompletedCalls++
          agentIds.push((input as unknown as Record<string, unknown>).agent_id)
          return mode === 'override' || taskCompletedCalls === 1
            ? { decision: 'block', reason: `WP2_RUNNER_TASK_BLOCK_${mode}` }
            : {}
        } }] }],
        TeammateIdle: [{ hooks: [{ type: 'callback', callback: async input => {
          teammateIdleCalls++
          agentIds.push((input as unknown as Record<string, unknown>).agent_id)
          if (mode === 'override') return { continue: false, stopReason: 'WP2_RUNNER_CONTINUE_FALSE' }
          return teammateIdleCalls === 1
            ? { decision: 'block', reason: 'WP2_RUNNER_IDLE_BLOCK' }
            : {}
        } }] }],
      })
      const runnerTaskId = teammate.agentId
      setAppState(previous => ({
        ...previous,
        tasks: {
          ...previous.tasks,
          [runnerTaskId]: {
            id: runnerTaskId, type: 'in_process_teammate', status: 'running',
            description: 'WP2 runner', toolUseId: 'tool', startTime: Date.now(),
            identity: teammate, prompt: 'RUNNER_PROMPT', permissionMode: 'default',
            awaitingPlanApproval: false, pendingUserMessages: [], isIdle: false,
            shutdownRequested: false, lastReportedToolCount: 0, lastReportedTokenCount: 0,
          },
        },
      }))
      active = {
        mode, assistantCount: 0,
        firstBlocked: mode === 'block' ? createGate() : undefined,
        continueRound: mode === 'block' ? createGate() : undefined,
      }
      const runner = runInProcessTeammate({
        identity: teammate, taskId: runnerTaskId, prompt: 'RUNNER_PROMPT',
        description: 'WP2 runner', teammateContext: teammate, toolUseContext: context,
        abortController, systemPrompt: 'WP2_RUNNER_SYSTEM', systemPromptMode: 'replace',
      })
      const waitFor = async (predicate: () => boolean) => {
        const deadline = Date.now() + 5000
        while (!predicate()) {
          if (Date.now() >= deadline) throw new Error('Timed out waiting for runner decision')
          await Bun.sleep(10)
        }
      }
      try {
        if (mode === 'block') {
          await active.firstBlocked!.promise
          const running = getAppState().tasks[runnerTaskId]
          expect(running).toMatchObject({ type: 'in_process_teammate', status: 'running', isIdle: false })
          const feedback = running?.type === 'in_process_teammate'
            ? running.messages?.filter(message => message.type === 'user' && message.isMeta &&
              JSON.stringify(message).includes('WP2_RUNNER_IDLE_BLOCK'))
            : []
          expect(feedback).toHaveLength(1)
          expect(await getTask(taskListId, taskId)).toMatchObject({ status: 'in_progress' })
          active.continueRound!.release()
        }
        await waitFor(() => {
          const task = getAppState().tasks[runnerTaskId]
          return task?.type === 'in_process_teammate' && task.isIdle
        })
        const idle = getAppState().tasks[runnerTaskId]
        expect(idle).toMatchObject({ type: 'in_process_teammate', status: 'running', isIdle: true })
        expect(await getTask(taskListId, taskId)).toMatchObject({ status: 'in_progress' })
        expect(active.assistantCount).toBe(mode === 'block' ? 2 : 1)
        expect(taskCompletedCalls).toBe(mode === 'block' ? 2 : 1)
        expect(teammateIdleCalls).toBe(mode === 'block' ? 2 : 1)
        expect(agentIds).toEqual(Array(mode === 'block' ? 4 : 2).fill(teammate.agentId))
        const taskFeedback = idle?.type === 'in_process_teammate'
          ? idle.messages?.filter(message => message.type === 'user' && message.isMeta &&
            JSON.stringify(message).includes('WP2_RUNNER_TASK_BLOCK_override'))
          : []
        expect(taskFeedback).toHaveLength(mode === 'override' ? 1 : 0)
      } finally {
        active.continueRound?.release()
        release()
        abortController.abort()
        await runner.catch(() => {})
        restoreHome()
      }
    }
  }, 20_000)
})

type RunnerFailure = 'invalid-hook-failure' | 'exit-code-failure' | 'timeout-abort-failure' | 'resource-unregister-failure'

function runnerFailureHook(event: 'SubagentStart' | 'TaskCompleted' | 'TeammateIdle', trace: string, failure: RunnerFailure) {
  const output = event === 'SubagentStart'
    ? { hookSpecificOutput: { hookEventName: event, additionalContext: 'LATE_RUNNER_CONTEXT' } }
    : { decision: 'block', reason: 'LATE_RUNNER_FEEDBACK' }
  const prefix = `input=$(cat); printf '%s\\n' "$input" >> '${trace}';`
  if (failure === 'invalid-hook-failure') return { type: 'command' as const, command: `${prefix} printf not-json` }
  if (failure === 'exit-code-failure') return { type: 'command' as const, command: `${prefix} printf WP2_RUNNER_EXIT >&2; exit 2` }
  if (failure === 'timeout-abort-failure') return {
    type: 'command' as const, timeout: 0.05,
    command: `${prefix} sleep 0.3; printf '%s' '${JSON.stringify(output)}'`,
  }
  return {
    type: 'command' as const,
    command: `${prefix} : > '${trace}.started'; while [ ! -f '${trace}.release' ]; do sleep 0.02; done; printf '%s' '${JSON.stringify(output)}'`,
  }
}

async function runRunnerFailure(
  event: 'SubagentStart' | 'TaskCompleted' | 'TeammateIdle',
  failure: RunnerFailure,
): Promise<void> {
  const restoreHome = await useTemporarySdkHome(`wp2-runner-${event}-${failure}-`)
  const { createAssistantMessage } = await import('../src/utils/messages.ts')
  const { runInProcessTeammate } = await import('../src/utils/swarm/inProcessRunner.ts')
  const {
    clearRegisteredHooks,
    registerHookCallbacks,
    setIsInteractive,
  } = await import('../src/bootstrap/state.ts')
  const { createTeammateContext, runWithTeammateContext } = await import('../src/utils/teammateContext.ts')
  const { createTask, getTask, getTaskListId } = await import('../src/utils/tasks.ts')
  const trace = join(process.env.HOME!, `${event}-${failure}.jsonl`)
  const decisionMade = createGate()
  const continueRound = createGate()
  const requests: import('../src/types/message.ts').Message[][] = []
  let decision: { blockingErrors: import('../src/types/message.ts').Message[]; preventContinuation: boolean } | undefined
  mock.module('../src/services/compact/autoCompact.ts', () => ({
    getAutoCompactThreshold: () => Number.POSITIVE_INFINITY,
  }))
  mock.module('../src/query.ts', () => ({
    query: async function* (params: {
      messages: import('../src/types/message.ts').Message[]
      systemPrompt: import('../src/utils/systemPromptType.ts').SystemPrompt
      userContext: Record<string, string>
      systemContext: Record<string, string>
      toolUseContext: ToolUseContext
      querySource: import('../src/constants/querySource.ts').QuerySource
    }) {
      requests.push([...params.messages])
      const conversation = [...params.messages]
      const assistant = createAssistantMessage({ content: `RUNNER_${event}_${failure}` })
      conversation.push(assistant)
      yield assistant
      if (event === 'SubagentStart') return
      const iterator = handleStopHooks(
        conversation, [assistant], params.systemPrompt,
        params.userContext, params.systemContext,
        params.toolUseContext, params.querySource,
      )
      while (true) {
        const next = await iterator.next()
        if (next.done) {
          decision = next.value
          break
        }
        conversation.push(next.value as import('../src/types/message.ts').Message)
        yield next.value
      }
      decisionMade.release()
      await continueRound.promise
    },
  }))
  clearRegisteredHooks()
  setIsInteractive(false)
  const release = registerHookCallbacks({
    [event]: [{ hooks: [runnerFailureHook(event, trace, failure)] }],
  })
  const abortController = new AbortController()
  const teammate = createTeammateContext({
    agentId: `worker-${event}-${failure}@wp2-task-team`,
    agentName: 'worker', teamName: 'wp2-task-team', parentSessionId: 'parent',
    planModeRequired: false, abortController,
  })
  const { context, setAppState, getAppState } = await createTaskToolContext('turn-local-agent@wp2-task-team')
  context.abortController = abortController
  const taskListId = await runWithTeammateContext(teammate, () => getTaskListId())
  const taskId = event === 'SubagentStart' ? '' : await runWithTeammateContext(teammate, () => createTask(taskListId, {
    subject: `RUNNER_${event}_${failure}`, description: 'real runner failure task',
    status: 'in_progress', owner: teammate.agentName, blocks: [], blockedBy: [],
  }))
  const runnerTaskId = teammate.agentId
  setAppState(previous => ({
    ...previous,
    tasks: {
      ...previous.tasks,
      [runnerTaskId]: {
        id: runnerTaskId, type: 'in_process_teammate', status: 'running',
        description: 'WP2 failure runner', toolUseId: 'tool', startTime: Date.now(),
        identity: teammate, prompt: 'RUNNER_PROMPT', permissionMode: 'default',
        awaitingPlanApproval: false, pendingUserMessages: [], isIdle: false,
        shutdownRequested: false, lastReportedToolCount: 0, lastReportedTokenCount: 0,
      },
    },
  }))
  const runner = runInProcessTeammate({
    identity: teammate, taskId: runnerTaskId, prompt: 'RUNNER_PROMPT',
    description: 'WP2 failure runner', teammateContext: teammate, toolUseContext: context,
    abortController, systemPrompt: 'WP2_RUNNER_SYSTEM', systemPromptMode: 'replace',
  })
  try {
    if (failure === 'resource-unregister-failure') {
      const deadline = Date.now() + 5_000
      while (!existsSync(`${trace}.started`) && Date.now() < deadline) await Bun.sleep(10)
      expect(existsSync(`${trace}.started`)).toBe(true)
      release()
      abortController.abort()
      const { writeFile } = await import('node:fs/promises')
      await writeFile(`${trace}.release`, 'release')
      await runner
    } else if (event === 'SubagentStart') {
      const deadline = Date.now() + 5_000
      while (requests.length === 0 && Date.now() < deadline) await Bun.sleep(10)
      expect(requests).toHaveLength(1)
      expect(JSON.stringify(requests[0])).not.toContain('LATE_RUNNER_CONTEXT')
    } else {
      await decisionMade.promise
      expect(decision?.blockingErrors).toHaveLength(1)
      expect(JSON.stringify(decision?.blockingErrors)).not.toContain('LATE_RUNNER_FEEDBACK')
      expect(getAppState().tasks[runnerTaskId]).toMatchObject({ type: 'in_process_teammate', isIdle: false })
      if (event === 'TaskCompleted') {
        expect(await getTask(taskListId, taskId)).toMatchObject({ status: 'in_progress' })
      }
    }
    const events = (await import('node:fs/promises')).readFile(trace, 'utf8')
    const inputs = (await events).split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject(event === 'SubagentStart'
      ? { hook_event_name: event, agent_id: expect.any(String), agent_type: teammate.agentName }
      : { hook_event_name: event, agent_id: teammate.agentId })
    if (event === 'TaskCompleted') expect(await getTask(taskListId, taskId)).toMatchObject({ status: 'in_progress' })
    expect(JSON.stringify(requests)).not.toContain('LATE_RUNNER_CONTEXT')
  } finally {
    continueRound.release()
    release()
    abortController.abort()
    const { writeFile } = await import('node:fs/promises')
    await writeFile(`${trace}.release`, 'release').catch(() => {})
    await runner.catch(() => {})
    restoreHome()
  }
}

describe('WP2-D real inProcessRunner failure consumers', () => {
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'SubagentStart failure still starts correct agent: runner %s', failure => runRunnerFailure('SubagentStart', failure), 15_000)
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'TaskCompleted failure preserves task state: runner %s', failure => runRunnerFailure('TaskCompleted', failure), 15_000)
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'TeammateIdle failure preserves idle ownership: %s', failure => runRunnerFailure('TeammateIdle', failure), 15_000)
})
