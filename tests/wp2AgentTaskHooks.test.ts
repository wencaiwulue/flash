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

  test('stop payload uses only background work and owner session crons', async () => {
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
      ownerSessionId: 'parent',
      includeLegacyCrons: false,
    })
    expect(payload).toEqual({
      background_tasks: [{ id: shellRunning.id, type: 'shell', status: 'running', description: shellRunning.description, command: shellRunning.command }],
      session_crons: [{ id: 'a', schedule: '*/5 * * * *', recurring: true, prompt: 'A' }],
    })
  })

  test('stop payload clips text at 1000 characters with an exact remainder', async () => {
    const { buildStopHookPayload } = await import('../src/utils/hooks/stopHookPayload.ts')
    const long = 'x'.repeat(1001)
    const payload = buildStopHookPayload({
      tasks: [{ id: 'shell', type: 'local_bash', status: 'pending', description: long, command: long } as TaskState],
      crons: [{ id: 'cron', cron: '* * * * *', prompt: long, recurring: false, ownerSessionId: 'parent' }],
      ownerSessionId: 'parent',
      includeLegacyCrons: false,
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
    const payload = buildStopHookPayload({ tasks, crons: [], ownerSessionId: 'parent', includeLegacyCrons: false })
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
      await CronCreateTool.call({ cron: '* * * * *', prompt: 'HOST_LATE', recurring: true, durable: false })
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
    const { runWithParentSnapshot } = await import('../src/utils/sdkQueryScope.ts')
    setOriginalCwd(home)
    setProjectRoot(home)
    const queries: Array<ReturnType<typeof createSdkQuery>> = []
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
                      await CronCreateTool.call({
                        cron: '* * * * *', prompt: `${prompt}_LATE_CRON`, recurring: true, durable: false,
                      })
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
      await queries[0]!.close()
      expect(getSessionCronTasks().map(task => task.prompt)).toEqual(['B_CRON', 'LEGACY_CRON'])

      const fired: string[] = []
      let now = Date.now()
      await runWithParentSnapshot(undefined, async () => {
        const { setHookOwnerContext } = await import('../src/utils/hooks/hookOwnerContext.ts')
        setHookOwnerContext({ sessionId: getSessionCronTasks()[0]!.ownerSessionId!, promptId: undefined, transcriptPath: '', cwd: home })
        const scheduler = createCronScheduler({
          now: () => now,
          isLoading: () => false,
          onFire: prompt => fired.push(prompt),
        })
        schedulers.add(scheduler)
        scheduler.start()
        let deadline = Date.now() + 3000
        while (scheduler.getNextFireTime() === null && Date.now() < deadline) await Bun.sleep(20)
        expect(scheduler.getNextFireTime()).not.toBeNull()
        now += 60_000
        deadline = Date.now() + 3000
        while (fired.length === 0 && Date.now() < deadline) await Bun.sleep(20)
      })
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
        for (const message of params.messages) {
          if (message.type === 'attachment' && message.attachment.type === 'hook_additional_context' && message.attachment.hookEvent === 'SubagentStart') {
            yield message
          }
        }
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
      for (const messages of requests) {
        expect(JSON.stringify(messages).split('TEAMMATE_START_CONTEXT')).toHaveLength(2)
      }
      expect(JSON.stringify(requests[2])).toContain('WP2_COMPACT_SUMMARY')
    } finally {
      release()
      abortController.abort()
      await runner.catch(() => {})
    }
  }, 15_000)
})
