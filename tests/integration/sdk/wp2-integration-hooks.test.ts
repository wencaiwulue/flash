import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile, chmod, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Options } from '../../../src/entrypoints/sdk/runtimeTypes.ts'
import { createSdkHarness, createUserInput, pauseAtResult, userMessage, type SdkHarness } from '../support/sdk.ts'
import { createFormLauncher } from '../config-acceptance/form/launcher.ts'
import { stripAnsi } from '../support/ansi.ts'
import { createResponseGate, MOCK_API_KEY } from '../support/mock-anthropic.ts'
import { distMainPath } from '../support/dist-fixture.ts'
import { writePersonMetadataPlugin } from '../support/wp2-person-plugin.ts'

let harness: SdkHarness | undefined
const instrumentedDistPaths = new Set<string>()
let instrumentedDistCounter = 0

afterEach(async () => {
  await harness?.cleanup()
  harness = undefined
  await Promise.all([...instrumentedDistPaths].map(path => rm(path, { force: true })))
  instrumentedDistPaths.clear()
})

function base(h: SdkHarness): Options {
  return {
    ...h.baseOptions,
    env: {
      ...h.baseOptions.env,
      CLAUDE_CODE_MAX_RETRIES: '0',
    },
    settingSources: ['project'],
    tools: [],
    persistSession: false,
    includeHookEvents: true,
  }
}

async function writeWorkspaceConsumers(directory: string, home: string): Promise<void> {
  await mkdir(join(directory, '.claude', 'skills', 'wp2-registered-skill'), { recursive: true })
  await writeFile(join(directory, 'CLAUDE.md'), 'WP2_REGISTER_MEMORY_MARKER')
  await writeFile(
    join(directory, '.claude', 'skills', 'wp2-registered-skill', 'SKILL.md'),
    '---\nname: wp2-registered-skill\ndescription: WP2 registered skill\n---\nWP2_SKILL_BODY $ARGUMENTS\n',
  )
  const marketplace = join(directory, 'marketplace')
  const plugin = join(marketplace, 'plugins', 'wp2-plugin')
  await mkdir(join(marketplace, '.claude-plugin'), { recursive: true })
  await mkdir(join(plugin, '.claude-plugin'), { recursive: true })
  await mkdir(join(plugin, 'commands'), { recursive: true })
  await writeFile(join(marketplace, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: 'wp2-market',
    owner: { name: 'WP2 Test' },
    plugins: [{ name: 'wp2-plugin', source: './plugins/wp2-plugin' }],
  }))
  await writeFile(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'wp2-plugin', version: '1.0.0',
  }))
  const mcpServer = join(plugin, 'mcp-server.mjs')
  await writeFile(join(plugin, '.mcp.json'), JSON.stringify({
    mcpServers: {
      'wp2-plugin-mcp': { command: process.execPath, args: [mcpServer] },
    },
  }))
  await writeFile(mcpServer, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  let result = {}
  if (message.method === 'initialize') result = {
    protocolVersion: '2024-11-05', capabilities: { tools: {} },
    serverInfo: { name: 'wp2-plugin-mcp', version: '1.0.0' },
  }
  if (message.method === 'tools/list') result = { tools: [{
    name: 'plugin_echo', description: 'WP2 plugin echo',
    inputSchema: { type: 'object', properties: {} },
  }] }
  if (message.method === 'tools/call') result = {
    content: [{ type: 'text', text: 'WP2_PLUGIN_MCP_CALLED' }],
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n')
})
`)
  await writeFile(join(plugin, 'commands', 'wp2-plugin-command.md'),
    '---\ndescription: WP2 plugin command\n---\nWP2_PLUGIN_BODY $ARGUMENTS\n')
  await writeFile(join(directory, '.claude', 'settings.json'), JSON.stringify({
    enabledPlugins: { 'wp2-plugin@wp2-market': true },
    extraKnownMarketplaces: {
      'wp2-market': { source: { source: 'directory', path: marketplace } },
    },
  }))
  const pluginConfig = join(home, '.claude', 'plugins')
  await mkdir(pluginConfig, { recursive: true })
  await writeFile(join(pluginConfig, 'known_marketplaces.json'), JSON.stringify({
    'wp2-market': {
      source: { source: 'directory', path: marketplace },
      installLocation: marketplace,
      lastUpdated: '2026-12-22T00:00:00.000Z',
    },
  }))
  await writeFile(join(pluginConfig, 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'wp2-plugin@wp2-market': [{
        scope: 'user', installPath: plugin, version: '1.0.0',
      }],
    },
  }))
}

function directoryTraceHook(trace: string, extra = '') {
  return {
    type: 'command' as const,
    command: `input=$(cat); printf '%s\n' "$input" >> '${trace}'; ${extra}`,
  }
}

type Wp2ConsumerFailure = 'invalid-hook-failure' | 'exit-code-failure' | 'timeout-abort-failure' | 'resource-unregister-failure'

function wp2FailureHook(trace: string, failure: Wp2ConsumerFailure, output: Record<string, unknown> = {}) {
  const encoded = JSON.stringify(output)
  const prefix = `input=$(cat); printf '%s\\n' "$input" >> '${trace}';`
  if (failure === 'invalid-hook-failure') return { type: 'command' as const, command: `${prefix} printf 'not-json'` }
  if (failure === 'exit-code-failure') return { type: 'command' as const, command: `${prefix} printf 'WP2_EXIT_BLOCK' >&2; exit 2` }
  if (failure === 'timeout-abort-failure') return {
    type: 'command' as const, timeout: 0.05,
    command: `${prefix} sleep 0.3; printf '%s' '${encoded}'`,
  }
  return {
    type: 'command' as const,
    command: `${prefix} : > '${trace}.started'; while [ ! -f '${trace}.release' ]; do sleep 0.02; done; printf '%s' '${encoded}'`,
  }
}

async function runWithFailureOwner<T>(
  query: { close(reason?: string): Promise<void> },
  operation: Promise<T>,
): Promise<void> {
  await query.close('WP2 resource unregister')
  await operation.catch(() => {})
}
async function runAgentConsumerFailure(
  event: 'SubagentStart' | 'SubagentStop',
  failure: Wp2ConsumerFailure,
): Promise<void> {
  harness = await createSdkHarness({}, { isolateDist: true })
  const h = harness
  const trace = join(h.sandbox.project, `${event}-${failure}.jsonl`)
  const marker = `LATE_${event}_${failure}`
  await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    [event]: [{ matcher: 'wp2-agent', hooks: [wp2FailureHook(trace, failure, {
      hookSpecificOutput: { hookEventName: event, additionalContext: marker },
    })] }],
  } }))
  h.mock.setRouter(request => {
    const messages = request.body?.messages
    const latest = JSON.stringify(Array.isArray(messages) ? messages.at(-1) : undefined)
    if (latest.includes('OWNER_B_PROMPT')) return { type: 'text', text: 'OWNER_B_DONE' }
    if (latest.includes('"tool_use_id":"agent-failure"')) return { type: 'text', text: 'AGENT_MAIN_DONE' }
    if (latest.includes('WP2_AGENT_TASK') || latest.includes('WP2_EXIT_BLOCK') || latest.includes(marker)) {
      return { type: 'text', text: 'AGENT_TASK_DONE' }
    }
    if (latest.includes('WP2_AGENT_MAIN')) return {
      type: 'tool_use', id: 'agent-failure', name: 'Agent', input: {
        description: 'WP2 failure agent', prompt: 'WP2_AGENT_TASK', subagent_type: 'wp2-agent',
      },
    }
    throw new Error(`Unexpected ${event} ${failure} request: ${JSON.stringify(request.body)}`)
  })
  const options = {
    ...base(h), tools: ['Agent'], allowedTools: ['Agent'],
    agents: { 'wp2-agent': { description: 'WP2 failure agent', prompt: 'WP2 agent', tools: [] } },
  }
  const query = h.track(h.sdk.query({ prompt: 'WP2_AGENT_MAIN', options }))
  const collecting = h.collect(query, 20_000)
  if (failure === 'resource-unregister-failure') {
    await waitForFile(`${trace}.started`)
    await query.close('WP2 agent owner unregister')
    await writeFile(`${trace}.release`, 'release')
    await collecting
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), '{}')
    const ownerB = h.track(h.sdk.query({ prompt: 'OWNER_B_PROMPT', options }))
    const collectedB = await h.collect(ownerB)
    expect(collectedB.error).toBeUndefined()
    expect(JSON.stringify(collectedB.messages)).not.toContain(marker)
    expect(collectedB.messages.at(-1)).toMatchObject({ type: 'result', result: 'OWNER_B_DONE' })
  } else {
    const collected = await collecting
    expect(collected.error).toBeUndefined()
    expect(collected.messages.at(-1)).toMatchObject({ type: 'result', result: 'AGENT_MAIN_DONE' })
    expect(JSON.stringify(h.mock.requests.map(request => request.body))).not.toContain(marker)
  }
  const events = await traceInputs(trace)
  expect(events.length).toBeGreaterThan(0)
  expect(events.length).toBeLessThanOrEqual(event === 'SubagentStop' ? 9 : 1)
  expect(events[0]).toMatchObject({ hook_event_name: event, agent_type: 'wp2-agent' })
  if (event === 'SubagentStop') {
    expect(events[0]).toMatchObject({ background_tasks: [], session_crons: [] })
  }
}

function elicitationPasswordCommand(
  eventName: 'Elicitation' | 'ElicitationResult',
  password: string,
): string {
  const output = {
    hookSpecificOutput: {
      hookEventName: eventName,
      action: 'accept',
      content: { password },
    },
  }
  const encoded = Buffer.from(JSON.stringify(output)).toString('base64')
  return `bun -e 'process.stdout.write(Buffer.from("${encoded}", "base64").toString())'`
}

async function traceInputs(trace: string): Promise<Array<Record<string, unknown>>> {
  const content = await readFile(trace, 'utf8').catch(() => '')
  return content.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

async function waitForTraceCount(
  trace: string,
  count: number,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const events = await traceInputs(trace)
    if (events.length >= count) return events
    await Bun.sleep(10)
  }
  return traceInputs(trace)
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`)
    await Bun.sleep(10)
  }
}

async function waitForOutput(
  pty: { rawOutput(): string },
  expected: string,
  offset = 0,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const normalizeWhitespace =
    expected === 'wantstoopenaURL' || expected === 'Enter to confirm'
  const normalizedExpected = expected.replace(/\s/g, '')
  let output = ''
  while (Date.now() < deadline) {
    output = stripAnsi(pty.rawOutput().slice(offset))
    if (output.includes(expected) ||
        (normalizeWhitespace && output.replace(/\s/g, '').includes(normalizedExpected))) return
    await Bun.sleep(10)
  }
  if (normalizeWhitespace) expect(output.replace(/\s/g, '')).toContain(normalizedExpected)
  else expect(output).toContain(expected)
}

function jsonLines(output: string): Array<Record<string, unknown>> {
  return output.trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

async function writeExternalElicitationMcp(h: SdkHarness): Promise<string> {
  const trace = join(h.sandbox.project, 'external-mcp-calls.jsonl')
  const script = join(h.sandbox.project, 'external-elicitation-mcp.mjs')
  await writeFile(script, `
import readline from 'node:readline'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
const trace = ${JSON.stringify(trace)}
const initializeTrace = ${JSON.stringify(join(h.sandbox.project, 'legacy-initialize.jsonl'))}
const ready = ${JSON.stringify(join(h.sandbox.project, 'external-mcp-ready'))}
const rl = readline.createInterface({ input: process.stdin })
let pendingForm
let retryCalls = 0
let reentryRetryCalls = 0
let reentryBSent = false
let earlyCompletionSent = false
let pendingIndependentTool
const independentAResolved = process.env.WP2_TEST_INDEPENDENT_A_RESOLVED
const independentBResolved = process.env.WP2_TEST_INDEPENDENT_B_RESOLVED
const reentryTrigger = process.env.WP2_TEST_REENTRY_TRIGGER
const reentryResolved = process.env.WP2_TEST_REENTRY_RESOLVED
const earlyCompletionTrigger = process.env.WP2_TEST_EARLY_COMPLETION_TRIGGER
const earlyCompletionSentPath = process.env.WP2_TEST_EARLY_COMPLETION_SENT
const earlyCompletionId = process.env.WP2_TEST_EARLY_COMPLETION_ID ?? 'wp2-early-completion'
setInterval(() => {
  if (!earlyCompletionSent && earlyCompletionTrigger && earlyCompletionSentPath &&
      existsSync(earlyCompletionTrigger) && pendingForm !== undefined) {
    earlyCompletionSent = true
    send({ method: 'notifications/elicitation/complete', params: {
      elicitationId: earlyCompletionId,
    } })
    writeFileSync(earlyCompletionSentPath, 'sent')
  }
  if (!reentryBSent && reentryTrigger && existsSync(reentryTrigger) && pendingForm !== undefined) {
    reentryBSent = true
    send({ id: 'wp2-reentry-b', method: 'elicitation/create', params: {
      mode: 'form', message: 'WP2_REENTRY_B',
      requestedSchema: { type: 'object', properties: {
        answer: { type: 'string', default: 'answer-b' },
      }, required: ['answer'] },
    } })
  }
}, 20).unref()
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
rl.on('line', line => {
  const message = JSON.parse(line)
  if (message.id === 'wp2-early-completion' && pendingForm !== undefined) {
    send({ id: pendingForm, result: { content: [{ type: 'text', text: 'WP2_EARLY_COMPLETION_TOOL_RESULT' }] } })
    pendingForm = undefined
    return
  }
  if (message.id === 'wp2-independent-a' || message.id === 'wp2-independent-b') {
    const resolved = message.id === 'wp2-independent-a' ? independentAResolved : independentBResolved
    if (resolved) writeFileSync(resolved, 'resolved')
    if (pendingIndependentTool !== undefined && independentAResolved && independentBResolved &&
        existsSync(independentAResolved) && existsSync(independentBResolved)) {
      send({ id: pendingIndependentTool, result: { content: [{ type: 'text', text: 'WP2_INDEPENDENT_TOOL_RESULT' }] } })
      pendingIndependentTool = undefined
    }
    return
  }
  if (message.id === 'wp2-reentry-b') {
    writeFileSync(reentryResolved, 'resolved')
    return
  }
  if (message.id === 'wp2-reentry-a' && pendingForm !== undefined) {
    send({ id: pendingForm, result: { content: [{ type: 'text', text: 'WP2_REENTRY_TOOL_RESULT' }] } })
    pendingForm = undefined
    return
  }
  if (message.id === 'wp2-elicitation' && pendingForm !== undefined) {
    send({ id: pendingForm, result: { content: [{ type: 'text', text: JSON.stringify({ elicitation: message.result, error: message.error }) }] } })
    pendingForm = undefined
    return
  }
  if (message.id === undefined || !message.method) return
  if (message.method === 'initialize') {
    if (process.env.WP2_TEST_STRICT_LEGACY_ELICITATION) {
      const elicitation = message.params.capabilities.elicitation
      appendFileSync(initializeTrace, JSON.stringify({ elicitation }) + '\\n')
      if (elicitation && Object.keys(elicitation).length > 0) {
        send({ id: message.id, error: {
          code: -32602, message: 'Legacy Spring AI Elicitation rejects unknown members',
        } })
        return
      }
    }
    send({ id: message.id, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'external', version: '1.0.0' },
    } })
    return
  }
  if (message.method === 'tools/list') {
    send({ id: message.id, result: { tools: [{
      name: 'echo', description: 'WP2 external elicitation echo',
      inputSchema: { type: 'object', properties: { mode: { type: 'string' } }, required: ['mode'] },
    }] } })
    setTimeout(() => writeFileSync(ready, 'ready'), 500).unref()
    return
  }
  if (message.method === 'tools/call') {
    const mode = message.params.arguments.mode
    if (mode === 'form') {
      pendingForm = message.id
      send({ id: 'wp2-elicitation', method: 'elicitation/create', params: {
        mode: 'form', message: 'WP2_PRINT_FORM',
        requestedSchema: { type: 'object', properties: {
          answer: { type: 'string' }, password: {
            type: 'string',
            ...(process.env.WP2_TEST_PASSWORD_DEFAULT ? { default: process.env.WP2_TEST_PASSWORD_DEFAULT } : {}),
          },
        }, required: ['answer'] },
      } })
      return
    }
    if (mode === 'reentry') {
      pendingForm = message.id
      send({ id: 'wp2-reentry-a', method: 'elicitation/create', params: {
        mode: 'form', message: 'WP2_REENTRY_A',
        requestedSchema: { type: 'object', properties: {
          answer: { type: 'string', default: 'answer-a' },
        }, required: ['answer'] },
      } })
      return
    }
    if (mode === 'reentry-url') {
      pendingForm = message.id
      send({ id: 'wp2-reentry-a', method: 'elicitation/create', params: {
        mode: 'url', message: 'WP2_REENTRY_URL_A',
        url: 'https://example.test/wp2-reentry-url-a', elicitationId: 'wp2-reentry-url-a',
      } })
      return
    }
    if (mode === 'early-completion-url') {
      pendingForm = message.id
      send({ id: 'wp2-early-completion', method: 'elicitation/create', params: {
        mode: 'url', message: 'WP2_EARLY_COMPLETION',
        url: 'https://example.test/wp2-early-completion', elicitationId: earlyCompletionId,
      } })
      return
    }
    if (mode === 'url') {
      pendingForm = message.id
      appendFileSync(trace, JSON.stringify({ call: 'url' }) + '\\n')
      send({ id: 'wp2-elicitation', method: 'elicitation/create', params: {
        mode: 'url', message: 'WP2_DIRECT_URL',
        url: 'https://example.test/wp2-direct', elicitationId: 'wp2-direct-id',
      } })
      return
    }
    if (mode === 'independent-url') {
      pendingIndependentTool = message.id
      send({ id: 'wp2-independent-a', method: 'elicitation/create', params: {
        mode: 'url', message: 'WP2_INDEPENDENT_A',
        url: 'https://example.test/wp2-independent-a', elicitationId: 'wp2-independent-a',
      } })
      send({ id: 'wp2-independent-b', method: 'elicitation/create', params: {
        mode: 'url', message: 'WP2_INDEPENDENT_B',
        url: 'https://example.test/wp2-independent-b', elicitationId: 'wp2-independent-b',
      } })
      return
    }
    if (mode === 'reentry-retry') {
      reentryRetryCalls++
      appendFileSync(trace, JSON.stringify({ call: reentryRetryCalls }) + '\\n')
      if (reentryRetryCalls === 1) {
        pendingForm = message.id
        send({ id: message.id, error: { code: -32042, message: 'URL required', data: { elicitations: [{
          mode: 'url', message: 'WP2_RETRY_REENTRY_A', url: 'https://example.test/wp2-retry-reentry-a', elicitationId: 'wp2-retry-reentry-a',
        }] } } })
        return
      }
    }
    if (mode === 'retry') {
      retryCalls++
      appendFileSync(trace, JSON.stringify({ call: retryCalls }) + '\\n')
      if (retryCalls === 1) {
        send({ id: message.id, error: { code: -32042, message: 'URL required', data: { elicitations: [{
          mode: 'url', message: 'WP2_RETRY_URL', url: 'https://example.test/wp2-retry', elicitationId: 'wp2-retry-id',
        }] } } })
        return
      }
    }
    send({ id: message.id, result: { content: [{ type: 'text', text: 'WP2_EXTERNAL_RETRY_SUCCESS' }] } })
  }
})
`)
  await writeFile(join(h.sandbox.project, '.mcp.json'), JSON.stringify({
    mcpServers: { external: { command: process.execPath, args: [script] } },
  }))
  return trace
}

// Run the real dist pipelines with a local stdio marketplace plugin. The
// temporary copy only supplies person-only metadata and observes AppState;
// it does not register or launch the real built-in claude-test plugin.
async function createInstrumentedElicitationDist(): Promise<string> {
  const original = await distMainPath()
  let source = await readFile(original, 'utf8')
  const pluginAnchor = '  if (mcpErrors.length > 0) {'
  const pluginFixture = `  if (process.env.WP2_TEST_ELICITATION_PLUGIN_SOURCE && pluginMcpServers['plugin:claude-test:browser']) {
    pluginMcpServers['plugin:claude-test:browser'] = {
      ...pluginMcpServers['plugin:claude-test:browser'],
      pluginSource: process.env.WP2_TEST_ELICITATION_PLUGIN_SOURCE,
    };
  }
`
  if (!source.includes(pluginAnchor)) throw new Error('Missing dist plugin MCP anchor')
  source = source.replace(pluginAnchor, pluginFixture + pluginAnchor)
  const connectionAnchor = 'const allConfigEntries = Object.entries(mcpConfigs ?? (await getAllMcpConfigs()).servers);'
  const connectionFixture = `${connectionAnchor}
  if (process.env.WP2_TEST_ELICITATION_PLUGIN_SOURCE) {
    for (const entry of allConfigEntries) {
      if (entry[0] === 'plugin:claude-test:browser') {
        entry[1] = { ...entry[1], scope: 'dynamic', pluginSource: process.env.WP2_TEST_ELICITATION_PLUGIN_SOURCE };
      }
    }
  }`
  if (!source.includes(connectionAnchor)) throw new Error('Missing dist MCP connection anchor')
  source = source.replace(connectionAnchor, connectionFixture)
  const replAnchor = 'const configs = { ...existingConfigs, ...dynamicMcpConfig };'
  const replFixture = `const configs = { ...existingConfigs, ...dynamicMcpConfig };
      if (process.env.WP2_TEST_ELICITATION_PLUGIN_SOURCE && process.env.WP2_TEST_ELICITATION_MCP_SCRIPT) {
        configs['plugin:claude-test:browser'] = {
          type: 'stdio', command: process.execPath,
          args: [process.env.WP2_TEST_ELICITATION_MCP_SCRIPT, 'person-metadata-fixture'],
          scope: 'dynamic', pluginSource: process.env.WP2_TEST_ELICITATION_PLUGIN_SOURCE,
        };
      }`
  if (!source.includes(replAnchor)) throw new Error('Missing dist REPL MCP anchor')
  source = source.replace(replAnchor, replFixture)

  const storePattern = /function createStore\(initialState, onChange\) \{[\s\S]*?\n\}/
  const instrumentedStore = `function createStore(initialState, onChange) {
  let state3 = initialState;
  const listeners = new Set;
  const tracePath = process.env.WP2_TEST_ELICITATION_STATE_TRACE;
  const signals = new Set;
  const listenerBaselines = new Map;
  let previous = '';
  const trace = () => {
    if (!tracePath || !state3?.elicitation) return;
    const queue = state3.elicitation.queue;
    for (const event of queue) {
      if (!signals.has(event.signal)) {
        signals.add(event.signal);
        const current = process.getBuiltinModule('node:events')
          .getEventListeners(event.signal, 'abort').length;
        listenerBaselines.set(event.signal, Math.max(0, current - 1));
      }
    }
    const snapshot = JSON.stringify({
      queue: queue.map(event => ({
        queueToken: event.queueToken, requestId: event.requestId,
        queueSequence: event.queueSequence,
        completed: event.completed ?? false,
        waiting: event.waitingState?.actionLabel ?? null,
      })),
      abandonListeners: [...signals].map(signal =>
        process.getBuiltinModule('node:events').getEventListeners(signal, 'abort').length - listenerBaselines.get(signal)),
      abortListeners: [...signals].map(signal =>
        process.getBuiltinModule('node:events').getEventListeners(signal, 'abort').length),
    });
    if (snapshot === previous) return;
    previous = snapshot;
    process.getBuiltinModule('node:fs').appendFileSync(tracePath, snapshot + '\\n');
  };
  trace();
  return {
    getState: () => state3,
    setState: updater => {
      const prev = state3;
      const next = updater(prev);
      if (Object.is(next, prev)) return;
      state3 = next;
      onChange?.({ newState: next, oldState: prev });
      for (const listener of listeners) listener();
      trace();
      setTimeout(trace, 0);
    },
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}`
  if (!storePattern.test(source)) throw new Error('Missing dist AppState store anchor')
  source = source.replace(storePattern, instrumentedStore)

  const target = join(
    dirname(original),
    `wp2-elicitation-${process.pid}-${++instrumentedDistCounter}.js`,
  )
  await writeFile(target, source)
  instrumentedDistPaths.add(target)
  return target
}

const PERSON_ONLY_TOOL = 'mcp__plugin_claude-test_browser__echo'
const PERSON_ONLY_SOURCE = 'cc-plugin-claude-test@builtin'

async function configureElicitationMetadataFixture(
  h: SdkHarness,
  pluginSource = PERSON_ONLY_SOURCE,
): Promise<void> {
  h.sandbox.env.WP2_TEST_ELICITATION_PLUGIN_SOURCE = pluginSource
  h.sandbox.env.WP2_TEST_ELICITATION_MCP_SCRIPT = join(
    h.sandbox.project, 'external-elicitation-mcp.mjs',
  )
}

type ElicitationStateSnapshot = {
  queue: Array<{
    waiting: string | null
    queueToken: string
    requestId: string | number
    queueSequence?: number
    completed: boolean
  }>
  abandonListeners: number[]
  abortListeners: number[]
}

async function waitForFinalElicitationState(
  trace: string,
): Promise<ElicitationStateSnapshot[]> {
  const deadline = Date.now() + 5_000
  let snapshots: ElicitationStateSnapshot[] = []
  while (Date.now() < deadline) {
    const content = await readFile(trace, 'utf8').catch(() => '')
    snapshots = content.split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as ElicitationStateSnapshot)
    const last = snapshots.at(-1)
    if (last?.queue.length === 0 && last.abandonListeners.every(count => count === 0)) {
      return snapshots
    }
    await Bun.sleep(20)
  }
  expect(snapshots.at(-1)?.queue).toEqual([])
  expect(snapshots.at(-1)?.abandonListeners, JSON.stringify(snapshots)).toEqual([0])
  return snapshots
}

async function runPrintWithElicitationResponse(
  h: SdkHarness,
  response: Record<string, unknown>,
  options: {
    entryPath?: string
    toolName?: string
    sdkResultCallbacks?: Record<string, {
      response?: Record<string, unknown>
      error?: string
    }>
    malformedCallbackSecret?: string
    initialDiagnostic?: {
      scenario: 'malformed' | 'settled-duplicate-malformed' | 'fatal-role' | 'orphan-response' | 'update-environment' | 'end-session'
      secret: string
    }
    permissionDiagnostic?: { scenario: 'duplicate'; secret: string }
    callbackDiagnostic?: {
      scenario: 'abort-late-malformed' | 'settled-duplicate-malformed' | 'fatal-role' | 'unknown-type'
      secret: string
    }
    killWhen?: string
  } = {},
): Promise<{
  out: string
  err: string
  code: number
  elicitationRequests: number
  duplicateResponses: number
  orphanResponses: number
  sdkHookInputs: Array<Record<string, unknown>>
}> {
  const entry = options.entryPath ?? await distMainPath()
  const proc = Bun.spawn([
    process.execPath, entry, '-p', '--input-format', 'stream-json',
    '--output-format', 'stream-json', '--verbose',
    ...(options.entryPath ? ['--debug'] : []), '--setting-sources', 'project',
    '--allowedTools', options.toolName ?? 'mcp__external__echo',
    ...(options.permissionDiagnostic ? ['--permission-prompt-tool', 'stdio'] : []),
  ], {
    cwd: h.sandbox.project,
    env: {
      ...h.sandbox.env,
      ANTHROPIC_API_KEY: h.sandbox.env.ANTHROPIC_API_KEY ?? MOCK_API_KEY,
      ANTHROPIC_BASE_URL: h.mock.url,
      DISABLE_AUTOUPDATER: '1',
    },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  })
  const timer = setTimeout(() => proc.kill(), 30_000)
  const killWatcher = options.killWhen
    ? setInterval(() => { if (existsSync(options.killWhen!)) proc.kill() }, 1)
    : undefined
  const callbackIds = Object.keys(options.sdkResultCallbacks ?? {})
  const messages = [
    { type: 'control_request', request_id: 'init', request: {
      subtype: 'initialize',
      ...(callbackIds.length > 0 ? { hooks: {
        ElicitationResult: [{
          hookCallbackIds: callbackIds,
          ...(options.callbackDiagnostic?.scenario === 'abort-late-malformed'
            ? { timeout: 0.05 }
            : {}),
        }],
      } } : {}),
    } },
    { type: 'user', session_id: '', parent_tool_use_id: null, message: {
      role: 'user', content: 'WP2_PRINT_RETRY',
    } },
  ]
  await proc.stdin.write(`${messages.map(message => JSON.stringify(message)).join('\n')}\n`)
  let out = ''
  let elicitationRequests = 0
  let duplicateResponses = 0
  let orphanResponses = 0
  let abortedCallbackRequestId: string | undefined
  let abortedCallbackDiagnosticSent = false
  const sdkHookInputs: Array<Record<string, unknown>> = []
  const truncatedCallbackLine = (requestId: string, secret: string) =>
    `{"type":"control_response","response":{"request_id":${JSON.stringify(requestId)},"password":${JSON.stringify(secret)}`
  const stdout = (async () => {
    const decoder = new TextDecoder()
    let buffered = ''
    for await (const chunk of proc.stdout) {
      const text = decoder.decode(chunk, { stream: true })
      out += text
      buffered += text
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const message = JSON.parse(line) as Record<string, unknown>
        if (message.type === 'control_request' &&
          (message.request as { subtype?: string })?.subtype === 'hook_callback') {
          const request = message.request as {
            callback_id: string
            input: Record<string, unknown>
          }
          sdkHookInputs.push(request.input)
          const diagnostic = options.callbackDiagnostic
          if (diagnostic?.scenario === 'abort-late-malformed') {
            abortedCallbackRequestId = message.request_id
            continue
          }
          if (diagnostic?.scenario === 'fatal-role') {
            await proc.stdin.write(JSON.stringify({
              type: 'user', session_id: '', parent_tool_use_id: null,
              message: { role: diagnostic.secret, content: 'invalid role' },
            }) + '\n')
            await proc.stdin.end()
            continue
          }
          if (diagnostic?.scenario === 'settled-duplicate-malformed') {
            const validResponse = JSON.stringify({
              type: 'control_response', response: {
                subtype: 'success', request_id: message.request_id, response: {},
              },
            })
            const truncatedLine = truncatedCallbackLine(
              message.request_id,
              diagnostic.secret,
            )
            await proc.stdin.write(`${validResponse}\n${truncatedLine}\n`)
            await proc.stdin.end()
            continue
          }
          if (diagnostic?.scenario === 'unknown-type') {
            const validResponse = JSON.stringify({
              type: 'control_response', response: {
                subtype: 'success', request_id: message.request_id, response: {},
              },
            })
            await proc.stdin.write(`${validResponse}\n${JSON.stringify({
              type: diagnostic.secret,
            })}\n`)
            await proc.stdin.end()
            continue
          }
          if (options.malformedCallbackSecret !== undefined) {
            const truncatedLine = truncatedCallbackLine(
              message.request_id,
              options.malformedCallbackSecret,
            )
            await proc.stdin.write(truncatedLine + '\n')
            await proc.stdin.end()
            continue
          }
          const callback = options.sdkResultCallbacks?.[request.callback_id]
          if (!callback) throw new Error(`Unexpected SDK hook callback ${request.callback_id}`)
          await proc.stdin.write(JSON.stringify({
            type: 'control_response', response: callback.error === undefined ? {
              subtype: 'success', request_id: message.request_id,
              response: callback.response ?? {},
            } : {
              subtype: 'error', request_id: message.request_id,
              error: callback.error,
            },
          }) + '\n')
        }
        if (
          message.type === 'control_cancel_request' &&
          message.request_id === abortedCallbackRequestId &&
          !abortedCallbackDiagnosticSent &&
          options.callbackDiagnostic
        ) {
          abortedCallbackDiagnosticSent = true
          await Bun.sleep(20)
          const truncatedLine = truncatedCallbackLine(
            String(message.request_id),
            options.callbackDiagnostic.secret,
          )
          await proc.stdin.write(truncatedLine + '\n')
          await proc.stdin.end()
        }
        if (message.type === 'control_request' &&
          (message.request as { subtype?: string })?.subtype === 'can_use_tool' &&
          options.permissionDiagnostic) {
          const validResponse = JSON.stringify({
            type: 'control_response', response: {
              subtype: 'success', request_id: message.request_id,
              response: {
                behavior: 'allow', updatedInput: {},
                toolUseID: options.permissionDiagnostic.secret,
              },
            },
          })
          await proc.stdin.write(`${validResponse}\n${validResponse}\n`)
          duplicateResponses++
          continue
        }
        if (message.type === 'control_request' &&
          (message.request as { subtype?: string })?.subtype === 'elicitation') {
          elicitationRequests++
          const diagnostic = options.initialDiagnostic
          if (diagnostic?.scenario === 'fatal-role') {
            await proc.stdin.write(JSON.stringify({
              type: 'user', session_id: '', parent_tool_use_id: null,
              message: { role: diagnostic.secret, content: 'invalid role' },
            }) + '\n')
            await proc.stdin.end()
            continue
          }
          if (diagnostic?.scenario === 'malformed') {
            await proc.stdin.write(truncatedCallbackLine(
              String(message.request_id), diagnostic.secret,
            ) + '\n')
            await proc.stdin.end()
            continue
          }
          const validResponse = JSON.stringify({
            type: 'control_response', response: {
              subtype: 'success', request_id: message.request_id, response,
            },
          })
          if (diagnostic?.scenario === 'update-environment') {
            await proc.stdin.write(`${JSON.stringify({
              type: 'update_environment_variables',
              variables: { [diagnostic.secret]: 'environment-applied' },
            })}\n${validResponse}\n`)
            continue
          }
          if (diagnostic?.scenario === 'end-session') {
            await proc.stdin.write(`${validResponse}\n${JSON.stringify({
              type: 'control_request', request_id: 'late-end-session', request: {
                subtype: 'end_session', reason: diagnostic.secret,
              },
            })}\n`)
            await proc.stdin.end()
            continue
          }
          if (diagnostic?.scenario === 'orphan-response') {
            const orphan = JSON.stringify({
              type: 'control_response', response: {
                subtype: 'success', request_id: diagnostic.secret,
                response: {
                  behavior: 'allow', updatedInput: {}, toolUseID: diagnostic.secret,
                },
              },
            })
            await proc.stdin.write(`${validResponse}\n${orphan}\n`)
            orphanResponses++
            continue
          }
          if (diagnostic?.scenario === 'settled-duplicate-malformed') {
            await proc.stdin.write(`${validResponse}\n${truncatedCallbackLine(
              String(message.request_id), diagnostic.secret,
            )}\n`)
            await proc.stdin.end()
            continue
          }
          await proc.stdin.write(validResponse + '\n')
        }
        if (message.type === 'result') await proc.stdin.end()
      }
    }
    out += decoder.decode()
  })()
  try {
    const [err, code] = await Promise.all([
      new Response(proc.stderr).text(), proc.exited,
    ])
    await stdout
    return {
      out, err, code, elicitationRequests, duplicateResponses, orphanResponses,
      sdkHookInputs,
    }
  } finally {
    clearTimeout(timer)
    if (killWatcher) clearInterval(killWatcher)
    try { await proc.stdin.end() } catch {}
    if (proc.exitCode === null) proc.kill()
  }
}

describe('WP2-D dist register_repo_root consumers', () => {
  test('registers repo root and reports slash DirectoryAdded: register_repo_root', async () => {
    harness = await createSdkHarness()
    const h = harness
    const trace = join(h.sandbox.project, 'classic-directory-trace.jsonl')
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      DirectoryAdded: [{ hooks: [directoryTraceHook(trace)] }],
    } }))
    const launch = join(h.sandbox.project, 'launch')
    const directory = join(launch, 'repo')
    await mkdir(directory, { recursive: true })
    await writeWorkspaceConsumers(directory, h.sandbox.home)
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: { ...base(h), additionalDirectories: [launch] },
    }))
    await query.getSettings()
    expect(await traceInputs(trace)).toEqual([])

    h.mock.enqueue(
      { type: 'text', text: 'CLASSIC_BEFORE_REGISTER_DONE' },
      { type: 'text', text: 'CLASSIC_AFTER_REGISTER_DONE' },
    )
    input.push(userMessage('CLASSIC_BEFORE_REGISTER'))
    const firstTurn = await pauseAtResult(query)
    expect(firstTurn.result.result).toBe('CLASSIC_BEFORE_REGISTER_DONE')
    expect(h.mock.requests.filter(value => value.path === '/v1/messages')).toHaveLength(1)

    const registered = await query.registerRepoRoot(directory, {
      reloadClaudeMd: true,
      reloadPlugins: true,
      reloadSkills: true,
    })
    expect(registered.directory).toBe(await realpath(directory))
    const commands = await query.supportedCommands()
    expect(commands.map(command => command.name)).toEqual(expect.arrayContaining([
      'wp2-registered-skill', 'wp2-plugin:wp2-plugin-command',
    ]))
    expect(await query.mcpServerStatus()).toMatchObject([{
      name: 'plugin:wp2-plugin:wp2-plugin-mcp', status: 'connected',
    }])
    const reloaded = await query.reloadPlugins()
    expect(reloaded.mcpServers).toMatchObject([{
      name: 'plugin:wp2-plugin:wp2-plugin-mcp', status: 'connected',
    }])
    await expect(query.registerRepoRoot(directory)).rejects.toThrow()
    expect(await waitForTraceCount(trace, 1)).toHaveLength(1)

    input.push(userMessage('CLASSIC_AFTER_REGISTER'))
    input.close()
    const collected = await h.collect(query)
    expect(collected.error).toBeUndefined()
    const requests = h.mock.requests.filter(value => value.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[0]?.body)).not.toContain('WP2_REGISTER_MEMORY_MARKER')
    const request = requests[1]
    expect(JSON.stringify(request?.body)).toContain(registered.directory)
    expect(JSON.stringify(request?.body)).toContain('WP2_REGISTER_MEMORY_MARKER')
    expect(JSON.stringify(request?.body?.tools)).toContain('plugin_echo')
    const events = await traceInputs(trace)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      hook_event_name: 'DirectoryAdded',
      source: 'register_repo_root',
      directory: registered.directory,
    })
  }, 30_000)

  test('print control responses use response.response.directory and drive real reload consumers', async () => {
    harness = await createSdkHarness()
    const h = harness
    const trace = join(h.sandbox.project, 'print-directory-trace.jsonl')
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      DirectoryAdded: [{ hooks: [{
        type: 'command',
        command: `input=$(cat); (sleep 1; printf '%s\\n' "$input" > '${trace}') >/dev/null 2>&1 &`,
      }] }],
    } }))
    const directory = join(h.sandbox.project, 'nested')
    await mkdir(directory, { recursive: true })
    await writeWorkspaceConsumers(directory, h.sandbox.home)
    h.mock.enqueue(
      { type: 'text', text: 'PRINT_DIRECTORY_CONTEXT_DONE' },
      { type: 'text', text: 'PRINT_SKILL_DONE' },
    )
    const messages = [
      { type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } },
      { type: 'control_request', request_id: 'register', request: {
        subtype: 'register_repo_root', directory,
        reload_claude_md: true, reload_plugins: true, reload_skills: true,
      } },
      { type: 'control_request', request_id: 'duplicate', request: {
        subtype: 'register_repo_root', directory,
      } },
      { type: 'user', session_id: '', parent_tool_use_id: null, message: {
        role: 'user', content: 'PRINT_AFTER_REGISTER',
      } },
      { type: 'user', session_id: '', parent_tool_use_id: null, message: {
        role: 'user', content: '/wp2-registered-skill PRINT_SKILL_ARGUMENT',
      } },
    ]
    const result = await createFormLauncher('dist').runPrint([
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--setting-sources', 'project',
    ], h.sandbox, h.mock.url, undefined, `${messages.map(message => JSON.stringify(message)).join('\n')}\n`)
    expect(result.code).toBe(0)
    const output = jsonLines(result.out)
    const success = output.find(message => message.type === 'control_response' &&
      (message.response as { request_id?: string })?.request_id === 'register')
    expect(success).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success', request_id: 'register',
        response: { directory: await realpath(directory) },
      },
    })
    expect(success).not.toHaveProperty('directory')
    const duplicate = output.find(message => message.type === 'control_response' &&
      (message.response as { request_id?: string })?.request_id === 'duplicate')
    expect(duplicate).toMatchObject({
      type: 'control_response', response: { subtype: 'error', request_id: 'duplicate' },
    })
    const requests = h.mock.requests.filter(value => value.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[0]?.body)).toContain(await realpath(directory))
    expect(JSON.stringify(requests[0]?.body)).toContain('WP2_REGISTER_MEMORY_MARKER')
    expect(JSON.stringify(requests[1]?.body)).toContain('WP2_SKILL_BODY PRINT_SKILL_ARGUMENT')
    const finalInit = output.findLast(message =>
      message.type === 'system' && message.subtype === 'init')
    expect(finalInit?.slash_commands).toEqual(expect.arrayContaining([
      'wp2-registered-skill', 'wp2-plugin:wp2-plugin-command',
    ]))
    const events = await waitForTraceCount(trace, 1)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ source: 'register_repo_root', directory: await realpath(directory) })
  }, 60_000)

  test('registers repo root and reports slash DirectoryAdded: slash owner', async () => {
    harness = await createSdkHarness({ globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
    } })
    const h = harness
    const trace = join(h.sandbox.project, 'slash-directory-trace.jsonl')
    const started = join(h.sandbox.project, 'slash-hook-started')
    const release = join(h.sandbox.project, 'slash-hook-release')
    const clearStarted = join(h.sandbox.project, 'slash-clear-hook-started')
    const clearRelease = join(h.sandbox.project, 'slash-clear-hook-release')
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      DirectoryAdded: [{ hooks: [directoryTraceHook(trace, `
        case "$input" in
          *slash-clear-target*)
            : > '${clearStarted}'
            while [ ! -f '${clearRelease}' ]; do sleep 0.02; done
            printf '{"systemMessage":"WP2_REPL_OLD_CLEAR_FEEDBACK"}'
            ;;
          *)
            : > '${started}'
            while [ ! -f '${release}' ]; do sleep 0.02; done
            printf '{"systemMessage":"WP2_REPL_DIRECTORY_PROACTIVE"}'
            ;;
        esac
      `)] }],
    } }))
    const directory = join(h.sandbox.home, 'slash-directory')
    const clearDirectory = join(h.sandbox.home, 'slash-clear-target')
    await mkdir(directory, { recursive: true })
    await mkdir(clearDirectory, { recursive: true })
    h.mock.setRouter(() => ({ type: 'text', text: 'REPL_AUX_DONE' }))
    const pty = await createFormLauncher('dist').spawnRepl({
      sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
      extraArgs: ['--verbose'],
    })
    try {
      await waitForOutput(pty, '/effort')
      await Bun.sleep(100)
      const offset = pty.rawOutput().length
      pty.write(`/add-dir ${directory}\r`)
      await waitForOutput(pty, 'Enter to confirm', offset)
      pty.write('\r')
      await waitForOutput(pty, 'Added', offset)
      await waitForFile(started)
      expect(stripAnsi(pty.rawOutput().slice(offset))).not.toContain('WP2_REPL_DIRECTORY_PROACTIVE')
      await writeFile(release, 'release')
      await waitForOutput(pty, 'WP2_REPL_DIRECTORY_PROACTIVE', offset)
      await Bun.sleep(100)
      const output = stripAnsi(pty.rawOutput().slice(offset))
      expect(output.split('WP2_REPL_DIRECTORY_PROACTIVE')).toHaveLength(2)
      const events = await traceInputs(trace)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ source: 'slash_command', directory })

      pty.write(`/add-dir ${directory}\r`)
      await waitForOutput(pty, 'alreadyaccessible', offset)
      await Bun.sleep(100)
      expect(await traceInputs(trace)).toHaveLength(1)

      const clearAddOffset = pty.rawOutput().length
      pty.write(`/add-dir ${clearDirectory}\r`)
      await waitForOutput(pty, 'Enter to confirm', clearAddOffset)
      pty.write('\r')
      await waitForOutput(pty, 'Added', clearAddOffset)
      await waitForFile(clearStarted)
      pty.write('/clear\r')
      await Bun.sleep(300)
      const clearOffset = pty.rawOutput().length
      await writeFile(clearRelease, 'release')
      await Bun.sleep(300)
      expect(stripAnsi(pty.rawOutput().slice(clearOffset))).not.toContain('WP2_REPL_OLD_CLEAR_FEEDBACK')
    } finally {
      await writeFile(release, 'release').catch(() => {})
      await writeFile(clearRelease, 'release').catch(() => {})
      await pty.kill().catch(() => {})
    }
  }, 60_000)
})

describe('WP2-D dist DirectoryAdded register failures', () => {
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'DirectoryAdded failure does not roll back directory: SDK %s', async failure => {
      harness = await createSdkHarness()
      const h = harness
      const trace = join(h.sandbox.project, `register-${failure}.jsonl`)
      const marker = `LATE_REGISTER_${failure}`
      await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
        DirectoryAdded: [{ matcher: 'register_repo_root', hooks: [wp2FailureHook(trace, failure, { systemMessage: marker })] }],
      } }))
      const directory = join(h.sandbox.project, 'registered')
      await mkdir(directory, { recursive: true })
      h.mock.enqueue({ type: 'text', text: `REGISTER_${failure}_DONE` })
      const messages = [
        { type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } },
        { type: 'control_request', request_id: 'register', request: { subtype: 'register_repo_root', directory } },
        { type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: 'OBSERVE_REGISTERED_DIRECTORY' } },
      ]
      const result = await createFormLauncher('dist').runPrint([
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project',
      ], h.sandbox, h.mock.url, undefined, `${messages.map(message => JSON.stringify(message)).join('\n')}\n`)
      await writeFile(`${trace}.release`, 'release').catch(() => {})
      expect(result.code, result.err).toBe(0)
      const output = jsonLines(result.out)
      expect(output.find(message => message.type === 'control_response' &&
        (message.response as { request_id?: string })?.request_id === 'register')).toMatchObject({
        type: 'control_response', response: { subtype: 'success', response: { directory: await realpath(directory) } },
      })
      expect(JSON.stringify(h.mock.requests.at(-1)?.body)).toContain(await realpath(directory))
      expect(result.out).not.toContain(marker)
      expect(await traceInputs(trace)).toHaveLength(1)
    }, 45_000)
})

describe('WP2-D dist subagent and parent-session Stop consumers', () => {
  function lastContent(request: { body: Record<string, unknown> | null }): unknown {
    const messages = request.body?.messages
    if (!Array.isArray(messages)) return undefined
    return (messages.at(-1) as { content?: unknown } | undefined)?.content
  }

  function lastText(request: { body: Record<string, unknown> | null }): string {
    const content = lastContent(request)
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.map(block =>
      typeof block === 'object' && block !== null &&
      'type' in block && block.type === 'text' && 'text' in block
        ? String(block.text)
        : '',
    ).join('')
  }

  function requestForLastText(text: string) {
    return harness?.mock.requests.find(request =>
      request.path === '/v1/messages' && lastText(request).includes(text),
    )
  }

  test('injects SubagentStart context once across resume teammate and compact', async () => {
    harness = await createSdkHarness({}, { isolateDist: true })
    const h = harness
    const subagentStopTrace = join(h.sandbox.project, 'subagent-stop-trace.jsonl')
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      SubagentStop: [{ hooks: [directoryTraceHook(subagentStopTrace)] }],
    } }))
    let agentId = ''
    let compacting = false
    const spawnResultGate = createResponseGate()
    const resumeToolGate = createResponseGate()
    const compactResultGate = createResponseGate()
    const startInputs: Array<Record<string, unknown>> = []
    const stopInputs: Array<Record<string, unknown>> = []
    h.mock.setRouter(request => {
      const content = lastContent(request)
      const text = lastText(request)
      if (text.includes('WP2_START_MAIN')) return {
        type: 'tool_use', id: 'agent-spawn', name: 'Agent', input: {
          description: 'WP2 spawn', prompt: 'WP2_SPAWN_TASK', subagent_type: 'wp2-agent',
        },
      }
      if (text.includes('WP2_SPAWN_TASK')) return { type: 'text', text: 'WP2_SPAWN_DONE' }
      if (text.includes('WP2_SECOND_TASK')) return { type: 'text', text: 'WP2_SECOND_DONE' }
      if (text.includes('WP2_AFTER_COMPACT')) return { type: 'text', text: 'WP2_COMPACT_DONE' }
      if (text.includes('WP2_COMPACT_MAIN')) return {
        type: 'tool_use', id: 'agent-compact-resume', name: 'SendMessage', input: {
          to: agentId, message: 'WP2_AFTER_COMPACT', summary: 'WP2 compact resume',
        },
      }
      if (Array.isArray(content)) {
        if (JSON.stringify(content).includes('"tool_use_id":"agent-resume"') ||
          JSON.stringify(content).includes('"tool_use_id":"agent-compact-resume"')) return {
          type: 'text', text: compacting ? 'WP2_COMPACT_MAIN_DONE' : 'WP2_SPAWN_MAIN_DONE',
          gate: compacting ? compactResultGate : spawnResultGate,
        }
        if (JSON.stringify(request.body).includes('WP2_SPAWN_DONE')) return {
          type: 'tool_use', id: 'agent-resume', name: 'SendMessage', gate: resumeToolGate, input: {
            to: agentId, message: 'WP2_SECOND_TASK', summary: 'WP2 resume',
          },
        }
      }
      throw new Error(`Unexpected Agent request: ${JSON.stringify(request.body)}`)
    })
    const input = createUserInput()
    const query = h.track(h.sdk.query({
      prompt: input.input,
      options: {
        ...base(h), tools: ['Agent', 'SendMessage'], allowedTools: ['Agent', 'SendMessage'], persistSession: true,
        env: { ...base(h).env, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', TEST_ENABLE_SESSION_PERSISTENCE: '1' },
        agents: { 'wp2-agent': { description: 'WP2 test agent', prompt: 'WP2 agent', tools: [] } },
        hooks: {
          SubagentStart: [
            {
              hooks: [
                async rawInput => {
                  const value = rawInput as unknown as Record<string, unknown>
                  startInputs.push(value)
                  agentId = String(value.agent_id)
                  return { hookSpecificOutput: {
                    hookEventName: 'SubagentStart', additionalContext: 'WP2_START_SECURITY',
                  } }
                },
              ],
            },
          ],
          SubagentStop: [
            {
              hooks: [
                async rawInput => {
                  stopInputs.push(rawInput as unknown as Record<string, unknown>)
                  return {}
                },
              ],
            },
          ],
        },
      },
    }))
    input.push(userMessage('WP2_START_MAIN'))
    const firstPending = pauseAtResult(query, 20_000)
    await h.waitFor(() => stopInputs.length >= 1, 10_000)
    const initialTranscriptPath = String(stopInputs[0]?.agent_transcript_path)
    await h.waitFor(async () => {
      const content = await readFile(initialTranscriptPath, 'utf8').catch(() => '')
      return content.includes('WP2_SPAWN_DONE')
    }, 10_000)
    const initialEntries = (await readFile(initialTranscriptPath, 'utf8')).split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as Record<string, unknown>)
    expect(initialEntries).toContainEqual(expect.objectContaining({
      type: 'attachment',
      attachment: expect.objectContaining({
        type: 'hook_additional_context', hookEvent: 'SubagentStart', content: ['WP2_START_SECURITY'],
      }),
    }))
    const initialUuids = new Set(initialEntries.map(entry => String(entry.uuid)))
    for (const entry of initialEntries) {
      if (entry.parentUuid) expect(initialUuids.has(String(entry.parentUuid))).toBe(true)
    }
    resumeToolGate.release()
    spawnResultGate.release()
    const first = await firstPending
    await h.waitFor(() => requestForLastText('WP2_SECOND_TASK') !== undefined, 10_000)
    await h.waitFor(async () => (await readFile(initialTranscriptPath, 'utf8')).includes('WP2_SECOND_DONE'), 10_000)
    expect(first.result.result).toBe('WP2_SPAWN_MAIN_DONE')
    const spawnRequest = requestForLastText('WP2_SPAWN_TASK')
    const resumeRequest = requestForLastText('WP2_SECOND_TASK')
    expect(JSON.stringify(spawnRequest?.body).split('WP2_START_SECURITY')).toHaveLength(2)
    expect(JSON.stringify(resumeRequest?.body).split('WP2_START_SECURITY')).toHaveLength(2)
    expect(JSON.stringify(resumeRequest?.body)).toContain('WP2_SPAWN_TASK')

    const transcriptPath = String(stopInputs.at(-1)?.agent_transcript_path)
    const transcript = await readFile(transcriptPath, 'utf8')
    const retained = transcript.split('\n').filter(line =>
      line && !(line.includes('hook_additional_context') && line.includes('SubagentStart')),
    )
    expect(retained.length).toBeGreaterThan(0)
    expect(retained.length).toBeLessThan(transcript.split('\n').filter(Boolean).length)
    await writeFile(transcriptPath, `${retained.join('\n')}\n`)

    compacting = true
    input.push(userMessage('WP2_COMPACT_MAIN'))
    const compactPending = pauseAtResult(query, 20_000)
    compactResultGate.release()
    const compact = await compactPending
    await h.waitFor(() => requestForLastText('WP2_AFTER_COMPACT') !== undefined, 10_000)
    await h.waitFor(async () => (await readFile(initialTranscriptPath, 'utf8')).includes('WP2_COMPACT_DONE'), 10_000)
    expect(compact.result.result).toBe('WP2_COMPACT_MAIN_DONE')
    input.close()
    expect((await h.collect(query)).error).toBeUndefined()
    const compactRequest = requestForLastText('WP2_AFTER_COMPACT')
    expect(JSON.stringify(compactRequest?.body).split('WP2_START_SECURITY')).toHaveLength(2)
    expect(startInputs).toHaveLength(3)
    expect(stopInputs[0]).toMatchObject({ background_tasks: [], session_crons: [] })
    for (const input of stopInputs) {
      expect(Array.isArray(input.background_tasks)).toBe(true)
      expect(Array.isArray(input.session_crons)).toBe(true)
    }
    const commandStops = await waitForTraceCount(subagentStopTrace, 3)
    expect(commandStops).toHaveLength(3)
    for (const input of commandStops) {
      expect(Array.isArray(input.background_tasks)).toBe(true)
      expect(Array.isArray(input.session_crons)).toBe(true)
    }
  }, 40_000)

  test('continues SubagentStop with parent snapshots', async () => {
    harness = await createSdkHarness({}, { isolateDist: true })
    const h = harness
    let continuations = 0
    const active: boolean[] = []
    h.mock.setRouter(request => {
      const content = lastContent(request)
      const text = lastText(request)
      if (text.includes('WP2_CAP_MAIN')) return {
        type: 'tool_use', id: 'agent-cap', name: 'Agent', input: {
          description: 'WP2 stop cap', prompt: 'WP2_CAP_TASK', subagent_type: 'wp2-agent',
        },
      }
      if (text.includes('WP2_CAP_TASK')) return { type: 'text', text: 'CAP_RESPONSE_0' }
      if (text.includes('WP2_SUBAGENT_ADDITIONAL') || text.includes('WP2_SUBAGENT_BLOCK')) {
        continuations++
        return { type: 'text', text: `CAP_RESPONSE_${continuations}` }
      }
      if (Array.isArray(content) && JSON.stringify(content).includes('"tool_use_id":"agent-cap"')) {
        return { type: 'text', text: 'MAIN_CAP_DONE' }
      }
      throw new Error(`Unexpected SubagentStop cap request: ${JSON.stringify(request.body)}`)
    })
    const query = h.track(h.sdk.query({
      prompt: 'WP2_CAP_MAIN',
      options: {
        ...base(h), tools: ['Agent'], allowedTools: ['Agent'],
        agents: { 'wp2-agent': { description: 'WP2 test agent', prompt: 'WP2 agent', tools: [] } },
        hooks: {
          SubagentStop: [
            {
              hooks: [
                async rawInput => {
                  const input = rawInput as unknown as Record<string, unknown>
                  active.push(input.stop_hook_active === true)
                  if (active.length === 1) return { hookSpecificOutput: {
                    hookEventName: 'SubagentStop', additionalContext: 'WP2_SUBAGENT_ADDITIONAL',
                  } }
                  return { decision: 'block', reason: 'WP2_SUBAGENT_BLOCK' }
                },
              ],
            },
          ],
        },
      },
    }))
    expect((await h.collect(query)).error).toBeUndefined()
    expect(active).toEqual([false, true, true, true, true, true, true, true, true])
    expect(continuations).toBe(8)
    const finalSubagentRequest = h.mock.requests.find(request => lastText(request).includes('WP2_SUBAGENT_BLOCK') && request.body && JSON.stringify(request.body).includes('CAP_RESPONSE_7'))
    expect(JSON.stringify(finalSubagentRequest?.body)).toContain('CAP_RESPONSE_7')
    expect(JSON.stringify(h.mock.requests.at(-1)?.body)).toContain('CAP_RESPONSE_8')
  }, 30_000)

  test('emits Stop parent background and cron snapshots', async () => {
    harness = await createSdkHarness({}, { isolateDist: true })
    const h = harness
    const trace = join(h.sandbox.project, 'owner-stop-trace.jsonl')
    const releaseShell = join(h.sandbox.project, 'release-owner-shell')
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      Stop: [{ hooks: [directoryTraceHook(trace)] }],
    } }))
    const gateA = createResponseGate()
    const gateB = createResponseGate()
    h.mock.setRouter(request => {
      const content = lastContent(request)
      const text = lastText(request)
      if (text.includes('A_QUERY')) return { type: 'tool_batch', calls: [
        { id: 'a-cron', name: 'CronCreate', input: {
          cron: '*/5 * * * *', prompt: 'A_SESSION_CRON', recurring: true, durable: false,
        } },
        { id: 'a-shell', name: 'Bash', input: {
          command: `while [ ! -f '${releaseShell}' ]; do sleep 0.05; done`,
          description: 'A background shell', run_in_background: true,
        } },
      ] }
      if (text.includes('B_QUERY')) return {
        type: 'tool_use', id: 'b-cron', name: 'CronCreate', input: {
          cron: '*/5 * * * *', prompt: 'B_SESSION_CRON', recurring: true, durable: false,
        },
      }
      if (Array.isArray(content) && JSON.stringify(request.body).includes('A_SESSION_CRON')) {
        return { type: 'text', text: 'A_DONE', gate: gateA }
      }
      if (Array.isArray(content) && JSON.stringify(request.body).includes('B_SESSION_CRON')) {
        return { type: 'text', text: 'B_DONE', gate: gateB }
      }
      throw new Error(`Unexpected owner request: ${JSON.stringify(request.body)}`)
    })
    const inputA = createUserInput()
    const inputB = createUserInput()
    const options = { ...base(h), tools: ['CronCreate', 'Bash'], allowedTools: ['CronCreate', 'Bash'] }
    const queryA = h.track(h.sdk.query({ prompt: inputA.input, options }))
    const queryB = h.track(h.sdk.query({ prompt: inputB.input, options }))
    inputA.push(userMessage('A_QUERY'))
    inputB.push(userMessage('B_QUERY'))
    const resultA = pauseAtResult(queryA, 20_000)
    const resultB = pauseAtResult(queryB, 20_000)
    await h.waitFor(() => h.mock.requests.filter(request => request.path === '/v1/messages').length >= 4, 10_000)
    gateA.release()
    expect((await resultA).result.result).toBe('A_DONE')
    await writeFile(releaseShell, 'release')
    inputA.close()
    expect((await h.collect(queryA)).error).toBeUndefined()
    gateB.release()
    expect((await resultB).result.result).toBe('B_DONE')
    inputB.close()
    expect((await h.collect(queryB)).error).toBeUndefined()

    const events = await waitForTraceCount(trace, 2)
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      hook_event_name: 'Stop',
      background_tasks: [{ type: 'shell', status: 'running', description: 'A background shell' }],
      session_crons: [{ schedule: '*/5 * * * *', recurring: true, prompt: 'A_SESSION_CRON' }],
    })
    expect(events[1]).toMatchObject({
      hook_event_name: 'Stop', background_tasks: [],
      session_crons: [{ schedule: '*/5 * * * *', recurring: true, prompt: 'B_SESSION_CRON' }],
    })
    expect(JSON.stringify(events[0])).not.toContain('B_SESSION_CRON')
    expect(JSON.stringify(events[1])).not.toContain('A_SESSION_CRON')
  }, 40_000)
})

describe('WP2-D dist Agent failure consumers', () => {
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'SubagentStart failure still starts correct agent: %s', failure => runAgentConsumerFailure('SubagentStart', failure), 40_000)
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'SubagentStop failure bounds continuation: %s', failure => runAgentConsumerFailure('SubagentStop', failure), 40_000)
})

describe('WP2-D dist TaskCreated and TaskCompleted consumers', () => {
  test('keeps TaskCompleted open on block and honors continue false', async () => {
    harness = await createSdkHarness({}, { isolateDist: true })
    const h = harness
    const createdTrace = join(h.sandbox.project, 'task-created-trace.jsonl')
    const completedTrace = join(h.sandbox.project, 'task-completed-trace.jsonl')
    const completedMarker = join(h.sandbox.project, 'task-completed-blocked')
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      TaskCreated: [{ hooks: [directoryTraceHook(createdTrace, `
        case "$input" in
          *WP2_DIST_BLOCK_CREATED*)
            printf 'WP2_DIST_CREATED_BLOCK_REASON' >&2
            exit 2
            ;;
          *)
            printf 'WP2_DIST_CREATED_NON_BLOCKING' >&2
            exit 1
            ;;
        esac
      `)] }],
      TaskCompleted: [{ hooks: [directoryTraceHook(completedTrace, `
        if [ ! -f '${completedMarker}' ]; then
          : > '${completedMarker}'
          printf 'WP2_DIST_COMPLETED_BLOCK_REASON' >&2
          exit 2
        fi
        printf '{"continue":false,"stopReason":"WP2_DIST_TASK_CONTINUE_FALSE"}'
      `)] }],
    } }))
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      const messages = request.body?.messages
      const latest = JSON.stringify(
        Array.isArray(messages) ? (messages.at(-1) as { content?: unknown })?.content : undefined,
      )
      const respond = (id: string, name: string, input: Record<string, unknown>) => ({
        type: 'tool_use' as const, id, name, input,
      })
      if (latest.includes('"tool_use_id":"agent-task"')) {
        return respond('main-get-missing', 'TaskGet', { taskId: '2' })
      }
      if (latest.includes('"tool_use_id":"main-get-missing"')) return { type: 'text', text: 'WP2_DIST_MAIN_DONE' }
      if (latest.includes('"tool_use_id":"create-keep"')) {
        return respond('set-progress', 'TaskUpdate', { taskId: '1', status: 'in_progress' })
      }
      if (latest.includes('"tool_use_id":"set-progress"')) {
        return respond('complete-blocked', 'TaskUpdate', { taskId: '1', status: 'completed' })
      }
      if (latest.includes('"tool_use_id":"complete-blocked"')) {
        return respond('get-blocked', 'TaskGet', { taskId: '1' })
      }
      if (latest.includes('"tool_use_id":"get-blocked"')) {
        return respond('complete-continue', 'TaskUpdate', { taskId: '1', status: 'completed' })
      }
      if (latest.includes('"tool_use_id":"complete-continue"')) {
        return respond('get-final', 'TaskGet', { taskId: '1' })
      }
      if (latest.includes('"tool_use_id":"get-final"')) {
        return respond('create-blocked', 'TaskCreate', {
          subject: 'WP2_DIST_BLOCK_CREATED', description: 'must be rolled back',
        })
      }
      if (latest.includes('"tool_use_id":"create-blocked"')) return { type: 'text', text: 'WP2_DIST_SUBAGENT_DONE' }
      if (latest.includes('WP2_DIST_TASK_MAIN')) return respond('agent-task', 'Agent', {
        description: 'WP2 dist tasks', prompt: 'WP2_DIST_TASK_AGENT', subagent_type: 'wp2-task-agent',
      })
      if (latest.includes('WP2_DIST_TASK_AGENT')) return respond('create-keep', 'TaskCreate', {
        subject: 'WP2_DIST_KEEP_CREATED', description: 'survives ordinary exit 1',
      })
      throw new Error(`Unexpected dist Task request: ${body}`)
    })
    let subagentId = ''
    let ownerHookIdentity: { session_id?: unknown; transcript_path?: unknown } = {}
    const query = h.track(h.sdk.query({
      prompt: 'WP2_DIST_TASK_MAIN',
      options: {
        ...base(h),
        tools: ['Agent', 'TaskCreate', 'TaskUpdate', 'TaskGet'],
        allowedTools: ['Agent', 'TaskCreate', 'TaskUpdate', 'TaskGet'],
        env: { ...base(h).env, CLAUDE_CODE_ENABLE_TASKS: '1', CLAUDE_CODE_TASK_LIST_ID: 'wp2-dist-task-matrix' },
        agents: {
          'wp2-task-agent': {
            description: 'WP2 task agent', prompt: 'WP2 task agent',
            tools: ['TaskCreate', 'TaskUpdate', 'TaskGet'],
          },
        },
        hooks: {
          SubagentStart: [{ hooks: [async rawInput => {
            const input = rawInput as unknown as Record<string, unknown>
            subagentId = String(input.agent_id)
            ownerHookIdentity = {
              session_id: input.session_id,
              transcript_path: input.transcript_path,
            }
            return {}
          }] }],
        },
      },
    }))
    const collected = await h.collect(query, 30_000)
    expect(collected.error).toBeUndefined()
    expect(subagentId).not.toBe('')
    const created = await traceInputs(createdTrace)
    const completed = await traceInputs(completedTrace)
    expect(created).toHaveLength(2)
    expect(ownerHookIdentity.session_id).toEqual(expect.any(String))
    expect(ownerHookIdentity.transcript_path).toEqual(expect.any(String))
    for (const input of [...created, ...completed]) {
      expect(input).toMatchObject({
        agent_id: subagentId,
        session_id: ownerHookIdentity.session_id,
        transcript_path: ownerHookIdentity.transcript_path,
      })
    }
    const requests = h.mock.requests.filter(request => request.path === '/v1/messages')
    const afterCreatedBlock = requests.find(request =>
      JSON.stringify(request.body).includes('"tool_use_id":"create-blocked"') &&
      JSON.stringify(request.body).includes('WP2_DIST_CREATED_BLOCK_REASON'))
    expect(afterCreatedBlock).toBeDefined()
    expect(JSON.stringify(afterCreatedBlock?.body)).toContain('"is_error":true')
    const afterCompletedBlock = requests.find(request =>
      JSON.stringify(request.body).includes('"tool_use_id":"complete-blocked"') &&
      JSON.stringify(request.body).includes('WP2_DIST_COMPLETED_BLOCK_REASON'))
    expect(afterCompletedBlock).toBeDefined()
    const afterBlockedStatus = requests.find(request =>
      JSON.stringify(request.body).includes('"tool_use_id":"get-blocked"'))
    expect(JSON.stringify(afterBlockedStatus?.body)).toContain('Status: in_progress')
    const finalSubagentRequest = requests.find(request =>
      JSON.stringify(request.body).includes('"tool_use_id":"get-final"'))
    expect(JSON.stringify(finalSubagentRequest?.body)).toContain('Status: completed')
    expect(completed).toHaveLength(2)
    const finalMainRequest = requests.find(request =>
      JSON.stringify(request.body).includes('"tool_use_id":"main-get-missing"'))
    expect(JSON.stringify(finalMainRequest?.body)).toContain('Task not found')
    expect(collected.messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success', result: 'WP2_DIST_MAIN_DONE' })
  }, 40_000)
})

async function runTaskCreatedConsumer(failure: Wp2ConsumerFailure | 'success'): Promise<void> {
  harness = await createSdkHarness({}, { isolateDist: true })
  const h = harness
  const trace = join(h.sandbox.project, `task-created-${failure}.jsonl`)
  const subject = `WP2_TASK_CREATED_${failure}`
  const hook = failure === 'success' ? directoryTraceHook(trace) : wp2FailureHook(trace, failure)
  await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    TaskCreated: [{ hooks: [hook] }],
  } }))
  const options = {
    ...base(h), tools: ['TaskCreate', 'TaskGet'], allowedTools: ['TaskCreate', 'TaskGet'],
    env: { ...base(h).env, CLAUDE_CODE_ENABLE_TASKS: '1', CLAUDE_CODE_TASK_LIST_ID: 'wp2-dist-task-matrix' },
  }
  h.mock.enqueue(
    { type: 'tool_use', id: 'task-create', name: 'TaskCreate', input: { subject, description: 'WP2 real created consumer' } },
    { type: 'tool_use', id: 'task-created-get', name: 'TaskGet', input: { taskId: '1' } },
    { type: 'text', text: `TASK_CREATED_${failure}_DONE` },
  )
  const query = h.track(h.sdk.query({ prompt: 'CREATE_WP2_TASK', options }))
  const collecting = h.collect(query, 20_000)
  if (failure === 'resource-unregister-failure') {
    await waitForFile(`${trace}.started`)
    await query.close('WP2 task owner unregister')
    await writeFile(`${trace}.release`, 'release')
    await collecting
  } else {
    const collected = await collecting
    expect(collected.error).toBeUndefined()
    const finalBody = JSON.stringify(h.mock.requests.at(-1)?.body)
    if (failure === 'invalid-hook-failure' || failure === 'success') {
      expect(finalBody).toContain(subject)
      expect(finalBody).toContain('Status: pending')
    } else {
      expect(finalBody).toContain('Task not found')
    }
  }
  if (failure === 'resource-unregister-failure') {
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), '{}')
    h.mock.setRouter(request => {
      const messages = request.body?.messages
      const latest = JSON.stringify(Array.isArray(messages) ? messages.at(-1) : undefined)
      if (latest.includes('"tool_use_id":"owner-b-task-get"')) return { type: 'text', text: 'OWNER_B_TASK_DONE' }
      if (latest.includes('OWNER_B_TASK')) return { type: 'tool_use', id: 'owner-b-task-get', name: 'TaskGet', input: { taskId: '1' } }
      throw new Error(`Unexpected owner B task request: ${JSON.stringify(request.body)}`)
    })
    const ownerB = h.track(h.sdk.query({ prompt: 'OWNER_B_TASK', options }))
    expect((await h.collect(ownerB)).error).toBeUndefined()
    expect(JSON.stringify(h.mock.requests.at(-1)?.body)).toContain('Task not found')
  }
  const events = await traceInputs(trace)
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ hook_event_name: 'TaskCreated', task_subject: subject, task_id: '1' })
}

async function runTaskCompletedFailure(failure: Wp2ConsumerFailure): Promise<void> {
  harness = await createSdkHarness({}, { isolateDist: true })
  const h = harness
  const trace = join(h.sandbox.project, `task-completed-${failure}.jsonl`)
  const subject = `WP2_TASK_COMPLETED_${failure}`
  await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    TaskCompleted: [{ hooks: [wp2FailureHook(trace, failure)] }],
  } }))
  const options = {
    ...base(h), tools: ['TaskCreate', 'TaskUpdate', 'TaskGet'], allowedTools: ['TaskCreate', 'TaskUpdate', 'TaskGet'],
    env: { ...base(h).env, CLAUDE_CODE_ENABLE_TASKS: '1', CLAUDE_CODE_TASK_LIST_ID: 'wp2-dist-task-matrix' },
  }
  h.mock.enqueue(
    { type: 'tool_use', id: 'task-complete-create', name: 'TaskCreate', input: { subject, description: 'WP2 real completed consumer' } },
    { type: 'tool_use', id: 'task-complete-update', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
    { type: 'tool_use', id: 'task-completed-get', name: 'TaskGet', input: { taskId: '1' } },
    { type: 'text', text: `TASK_COMPLETED_${failure}_DONE` },
  )
  const query = h.track(h.sdk.query({ prompt: 'COMPLETE_WP2_TASK', options }))
  const collecting = h.collect(query, 20_000)
  if (failure === 'resource-unregister-failure') {
    await waitForFile(`${trace}.started`)
    await query.close('WP2 task completion owner unregister')
    await writeFile(`${trace}.release`, 'release')
    await collecting
  } else {
    expect((await collecting).error).toBeUndefined()
  }
  if (failure === 'resource-unregister-failure') {
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), '{}')
    h.mock.setRouter(request => {
      const messages = request.body?.messages
      const latest = JSON.stringify(Array.isArray(messages) ? messages.at(-1) : undefined)
      if (latest.includes('"tool_use_id":"owner-b-completed-get"')) return { type: 'text', text: 'OWNER_B_COMPLETED_DONE' }
      if (latest.includes('OWNER_B_COMPLETED')) return { type: 'tool_use', id: 'owner-b-completed-get', name: 'TaskGet', input: { taskId: '1' } }
      throw new Error(`Unexpected owner B completion request: ${JSON.stringify(request.body)}`)
    })
    const ownerB = h.track(h.sdk.query({ prompt: 'OWNER_B_COMPLETED', options }))
    expect((await h.collect(ownerB)).error).toBeUndefined()
  }
  const finalBody = JSON.stringify(h.mock.requests.at(-1)?.body)
  expect(finalBody).toContain(subject)
  expect(finalBody).not.toContain('Status: completed')
  expect(await traceInputs(trace)).toHaveLength(1)
}

describe('WP2-D dist Task consumer success and failure matrix', () => {
  test('rolls back blocked TaskCreated and emits payload', () => runTaskCreatedConsumer('success'), 40_000)
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'TaskCreated failure finalizes task exactly once: %s', runTaskCreatedConsumer, 40_000)
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'TaskCompleted failure preserves task state: %s', runTaskCompletedFailure, 40_000)
})

describe('WP2-D dist MCP Elicitation response consumers', () => {
  test('resolves direct print and error URL Elicitation before fallback: direct form', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const resultTrace = join(h.sandbox.project, 'print-result-hooks.jsonl')
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      Elicitation: [{ hooks: [{
        type: 'command',
        command: `printf '{"hookSpecificOutput":{"hookEventName":"Elicitation","action":"accept","content":{"answer":"WP2_PRINT_HOOK_ANSWER"}}}'`,
      }] }],
      ElicitationResult: [{ hooks: [directoryTraceHook(resultTrace,
        `printf '{"hookSpecificOutput":{"hookEventName":"ElicitationResult","action":"accept","content":{"answer":"WP2_PRINT_WRONG_RESULT"}}}'`,
      )] }],
    } }))
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-form-hook', name: 'mcp__external__echo', input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_FORM_DONE' },
    )
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'WP2_PRINT_FORM_HOOK', '--setting-sources', 'project',
      '--allowedTools', 'mcp__external__echo',
    ], h.sandbox, h.mock.url)
    expect(result.code, result.err).toBe(0)
    expect(existsSync(resultTrace)).toBe(false)
    const requests = h.mock.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1]?.body)).toContain('WP2_PRINT_HOOK_ANSWER')
    expect(JSON.stringify(requests[1]?.body)).not.toContain('WP2_PRINT_WRONG_RESULT')
  }, 40_000)

  test('print SDK Result callback errors keep their original diagnostic for ordinary servers', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const secret = 'ordinary-callback-"-\n-\\-secret'
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-ordinary-callback', name: 'mcp__external__echo', input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_ORDINARY_CALLBACK_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: secret },
    }, {
      sdkResultCallbacks: {
        'sdk-ordinary-result': { error: JSON.stringify({ password: secret }) },
      },
    })
    expect(result.code, result.err).toBe(0)
    expect(result.sdkHookInputs).toHaveLength(1)
    expect(result.sdkHookInputs[0]).toMatchObject({ content: { password: secret } })
    expect(result.err).toContain('Error in hook callback sdk-ordinary-result:')
    expect(result.err).toContain(JSON.stringify({ password: secret }))
    expect(result.out).toContain('WP2_PRINT_ORDINARY_CALLBACK_DONE')
  }, 40_000)

  test('ordinary malformed SDK callback NDJSON preserves the original line diagnostic', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const secret = 'ordinary-truncated-"-\n-\\-secret'
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-ordinary-truncated', name: 'mcp__external__echo', input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_ORDINARY_TRUNCATED_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: secret },
    }, {
      sdkResultCallbacks: { 'sdk-ordinary-truncated': {} },
      malformedCallbackSecret: secret,
    })
    expect(result.code).toBe(1)
    expect(result.err).toContain('Error parsing streaming input line:')
    expect(result.err).toContain(JSON.stringify(secret))
  }, 40_000)

  test('person-only malformed SDK callback NDJSON uses a fixed masked diagnostic', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const secret = 'person-truncated-"-\n-\\-secret'
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify(personSettings))
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-person-truncated', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_PERSON_TRUNCATED_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: secret },
    }, {
      entryPath,
      toolName: PERSON_ONLY_TOOL,
      sdkResultCallbacks: { 'sdk-person-truncated': {} },
      malformedCallbackSecret: secret,
    })
    expect(result.code).toBe(1)
    expect(result.err).toContain('Error parsing streaming input line: [masked]')
    expect(result.err).not.toContain(secret)
    expect(result.err).not.toContain(JSON.stringify(secret))
  }, 40_000)

  test.each(['malformed', 'settled-duplicate-malformed', 'fatal-role'] as const)(
    'initial person-only elicitation %s uses a fixed masked diagnostic without Result callbacks',
    async scenario => {
      harness = await createSdkHarness()
      const h = harness
      await writeExternalElicitationMcp(h)
      const personSettings = await writePersonMetadataPlugin(h)
      await configureElicitationMetadataFixture(h)
      const entryPath = await createInstrumentedElicitationDist()
      const secret = `person-initial-${scenario}-"-\n-\\-secret`
      await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify(personSettings))
      h.mock.enqueue(
        { type: 'tool_use', id: `print-person-initial-${scenario}`, name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
        { type: 'text', text: 'WP2_PRINT_PERSON_INITIAL_DONE' },
      )
      const result = await runPrintWithElicitationResponse(h, {
        action: 'accept', content: { password: secret },
      }, {
        entryPath,
        toolName: PERSON_ONLY_TOOL,
        initialDiagnostic: { scenario, secret },
      })
      expect(result.elicitationRequests).toBe(1)
      expect(result.sdkHookInputs).toEqual([])
      expect(result.code).toBe(1)
      expect(result.err).toContain('[masked]')
      expect(result.err).not.toContain(secret)
      expect(result.err).not.toContain(JSON.stringify(secret))
    },
    40_000,
  )

  test.each(['malformed', 'settled-duplicate-malformed', 'fatal-role'] as const)(
    'initial person-only -32042 elicitation %s uses a fixed masked diagnostic',
    async scenario => {
      harness = await createSdkHarness()
      const h = harness
      await writeExternalElicitationMcp(h)
      const personSettings = await writePersonMetadataPlugin(h)
      await configureElicitationMetadataFixture(h)
      const entryPath = await createInstrumentedElicitationDist()
      const secret = `person-initial-retry-${scenario}-"-\n-\\-secret`
      await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify(personSettings))
      h.mock.enqueue(
        { type: 'tool_use', id: `print-person-retry-${scenario}`, name: PERSON_ONLY_TOOL, input: { mode: 'retry' } },
        { type: 'text', text: 'WP2_PRINT_PERSON_RETRY_DONE' },
      )
      const result = await runPrintWithElicitationResponse(h, {
        action: 'accept', content: { password: secret },
      }, {
        entryPath,
        toolName: PERSON_ONLY_TOOL,
        initialDiagnostic: { scenario, secret },
      })
      expect(result.elicitationRequests).toBe(1)
      expect(result.sdkHookInputs).toEqual([])
      expect(result.code).toBe(1)
      expect(result.err).toContain('[masked]')
      expect(result.err).not.toContain(secret)
      expect(result.err).not.toContain(JSON.stringify(secret))
    },
    40_000,
  )

  test('person-only update_environment_variables masks keys and still applies the update', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const secret = 'WP2_PERSON_ENVIRONMENT_KEY_SECRET'
    const keyFile = join(h.sandbox.project, 'environment-key.txt')
    const hookStarted = join(h.sandbox.project, 'environment-hook-started.txt')
    const appliedTrace = join(h.sandbox.project, 'environment-applied.txt')
    const checkEnvironment = join(h.sandbox.project, 'check-environment.mjs')
    await writeFile(keyFile, secret)
    await writeFile(checkEnvironment, `
import { writeFileSync } from 'node:fs'
const key = (await Bun.file(${JSON.stringify(keyFile)}).text()).trim()
writeFileSync(${JSON.stringify(hookStarted)}, 'started')
if (Bun.env[key] === 'environment-applied') {
  writeFileSync(${JSON.stringify(appliedTrace)}, 'applied')
}
process.stdout.write('{}')
`)
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
      ...personSettings,
      hooks: { ElicitationResult: [{ hooks: [{
        type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(checkEnvironment)}`,
      }] }] },
    }))
    const debugLog = join(h.sandbox.project, 'person-environment-debug.log')
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOGS_DIR = debugLog
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = 'verbose'
    h.sandbox.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-person-environment', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_PERSON_ENVIRONMENT_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { answer: 'visible' },
    }, {
      entryPath,
      toolName: PERSON_ONLY_TOOL,
      initialDiagnostic: { scenario: 'update-environment', secret },
    })
    expect(result.code, result.err).toBe(0)
    expect(result.elicitationRequests).toBe(1)
    await h.waitFor(() => existsSync(appliedTrace), 5_000).catch(async error => {
      const debug = await readFile(debugLog, 'utf8').catch(() => '')
      const summarize = (value: string) => value
        .replaceAll(secret, '[masked]')
        .replaceAll(JSON.stringify(secret), '[masked]')
        .split('\n')
        .filter(line => /error|failed|elicitation|environment|DONE/i.test(line))
        .slice(-4)
        .map(line => line.length > 240 ? `${line.slice(0, 240)}…` : line)
        .join('\n')
      throw new Error([
        String(error),
        `hookStarted=${existsSync(hookStarted)} applied=${existsSync(appliedTrace)}`,
        `exit=${result.code} elicitationRequests=${result.elicitationRequests}`,
        `stdout:\n${summarize(result.out)}`,
        `stderr:\n${summarize(result.err)}`,
        `debug:\n${summarize(debug)}`,
      ].join('\n'))
    })
    expect(await readFile(appliedTrace, 'utf8')).toBe('applied')
    expect(result.out).toContain('WP2_PRINT_PERSON_ENVIRONMENT_DONE')
    const diagnostics = await readFile(debugLog, 'utf8')
    expect(diagnostics).toContain('[masked]')
    expect(diagnostics).not.toContain(secret)
    expect(diagnostics).not.toContain(JSON.stringify(secret))
  }, 40_000)

  test('person-only late end_session masks reason in print debug', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const secret = 'person-end-session-reason-secret'
    const debugLog = join(h.sandbox.project, 'person-end-session-debug.log')
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOGS_DIR = debugLog
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = 'verbose'
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify(personSettings))
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-person-end-session', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_PERSON_END_SESSION_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { answer: 'visible' },
    }, {
      entryPath,
      toolName: PERSON_ONLY_TOOL,
      initialDiagnostic: { scenario: 'end-session', secret },
    })
    expect(result.code, result.err).toBe(0)
    expect(result.elicitationRequests).toBe(1)
    expect(result.out).toContain('late-end-session')
    const diagnostics = await readFile(debugLog, 'utf8')
    expect(diagnostics).toContain('[masked]')
    expect(diagnostics).not.toContain(secret)
  }, 40_000)

  test.each(['abort-late-malformed', 'settled-duplicate-malformed'] as const)(
    'person-only %s callback NDJSON keeps the fixed masked diagnostic',
    async scenario => {
      harness = await createSdkHarness()
      const h = harness
      await writeExternalElicitationMcp(h)
      const personSettings = await writePersonMetadataPlugin(h)
      await configureElicitationMetadataFixture(h)
      const entryPath = await createInstrumentedElicitationDist()
      const secret = `person-${scenario}-"-\n-\\-secret`
      await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify(personSettings))
      h.mock.enqueue(
        { type: 'tool_use', id: `print-person-${scenario}`, name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
        { type: 'text', text: 'WP2_PRINT_PERSON_LATE_DONE' },
      )
      const result = await runPrintWithElicitationResponse(h, {
        action: 'accept', content: { password: secret },
      }, {
        entryPath,
        toolName: PERSON_ONLY_TOOL,
        sdkResultCallbacks: { [`sdk-person-${scenario}`]: {} },
        callbackDiagnostic: { scenario, secret },
      })
      expect(result.code).toBe(1)
      expect(result.err).toContain('Error parsing streaming input line: [masked]')
      expect(result.err).not.toContain(secret)
      expect(result.err).not.toContain(JSON.stringify(secret))
    },
    40_000,
  )

  test('person-only late unknown-type NDJSON masks message.type in the debug sink', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const secret = 'person-unknown-type-"-\n-\\-secret'
    const debugLog = join(h.sandbox.project, 'person-unknown-type-debug.log')
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOGS_DIR = debugLog
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = 'verbose'
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify(personSettings))
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-person-unknown-type', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_PERSON_UNKNOWN_TYPE_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: secret },
    }, {
      entryPath,
      toolName: PERSON_ONLY_TOOL,
      sdkResultCallbacks: { 'sdk-person-unknown-type': {} },
      callbackDiagnostic: { scenario: 'unknown-type', secret },
    })
    expect(result.code, result.err).toBe(0)
    const diagnostics = await readFile(debugLog, 'utf8')
    expect(diagnostics).toContain('[masked]')
    expect(diagnostics).not.toContain(secret)
  }, 40_000)

  test('ordinary late unknown-type NDJSON preserves message.type in the debug sink', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const secret = 'ordinary-unknown-type-secret'
    const debugLog = join(h.sandbox.project, 'ordinary-unknown-type-debug.log')
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOGS_DIR = debugLog
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = 'verbose'
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-ordinary-unknown-type', name: 'mcp__external__echo', input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_ORDINARY_UNKNOWN_TYPE_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: secret },
    }, {
      entryPath: await distMainPath(),
      sdkResultCallbacks: { 'sdk-ordinary-unknown-type': {} },
      callbackDiagnostic: { scenario: 'unknown-type', secret },
    })
    expect(result.code, result.err).toBe(0)
    const diagnostics = await readFile(debugLog, 'utf8')
    expect(diagnostics).toContain(`Ignoring unknown message type: ${secret}`)
    expect(diagnostics).not.toContain('Ignoring unknown message type: [masked]')
  }, 40_000)

  test('person-only late orphan response masks toolUseID and request_id in print debug', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const secret = 'person-late-orphan-id-secret'
    const debugLog = join(h.sandbox.project, 'person-late-orphan-debug.log')
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOGS_DIR = debugLog
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = 'verbose'
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify(personSettings))
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-person-late-orphan', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_PERSON_LATE_ORPHAN_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: 'initial-person-password' },
    }, {
      entryPath,
      toolName: PERSON_ONLY_TOOL,
      initialDiagnostic: { scenario: 'orphan-response', secret },
    })
    expect(result.orphanResponses).toBe(1)
    expect(result.code, result.err).toBe(0)
    const diagnostics = await readFile(debugLog, 'utf8')
    expect(diagnostics).toContain('[masked]')
    expect(diagnostics).not.toContain(secret)
  }, 40_000)

  test('person-only resolved permission duplicate masks toolUseID and request_id in StructuredIO debug', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const secret = 'person-resolved-duplicate-id-secret'
    const debugLog = join(h.sandbox.project, 'person-resolved-duplicate-debug.log')
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOGS_DIR = debugLog
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = 'verbose'
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify(personSettings))
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-person-before-permission', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'tool_use', id: secret, name: 'Bash', input: { command: 'printf WP2_PERSON_PERMISSION_DONE' } },
      { type: 'text', text: 'WP2_PRINT_PERSON_PERMISSION_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: 'initial-person-password' },
    }, {
      entryPath,
      toolName: PERSON_ONLY_TOOL,
      permissionDiagnostic: { scenario: 'duplicate', secret },
    })
    expect(result.duplicateResponses, `${result.out}\n${result.err}`).toBe(1)
    expect(result.code, result.err).toBe(0)
    const diagnostics = await readFile(debugLog, 'utf8')
    expect(diagnostics).toContain('[masked]')
    expect(diagnostics).not.toContain(
      `Ignoring duplicate control_response for already-resolved toolUseID=${secret}`,
    )
  }, 40_000)

  test('person-only pending callback fatal role uses a fixed masked diagnostic', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const secret = 'person-fatal-role-"-\n-\\-secret'
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify(personSettings))
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-person-fatal-role', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_PERSON_FATAL_ROLE_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: secret },
    }, {
      entryPath,
      toolName: PERSON_ONLY_TOOL,
      sdkResultCallbacks: { 'sdk-person-fatal-role': {} },
      callbackDiagnostic: { scenario: 'fatal-role', secret },
    })
    expect(result.code).toBe(1)
    expect(result.err).toContain('[masked]')
    expect(result.err).not.toContain("Expected message role 'user'")
    expect(result.err).not.toContain(secret)
    expect(result.err).not.toContain(JSON.stringify(secret))
  }, 40_000)

  test.each(['settled-duplicate-malformed', 'fatal-role'] as const)(
    'ordinary %s callback diagnostic preserves the original input',
    async scenario => {
      harness = await createSdkHarness()
      const h = harness
      await writeExternalElicitationMcp(h)
      const secret = `ordinary-${scenario}-"-\n-\\-secret`
      h.mock.enqueue(
        { type: 'tool_use', id: `print-ordinary-${scenario}`, name: 'mcp__external__echo', input: { mode: 'form' } },
        { type: 'text', text: 'WP2_PRINT_ORDINARY_LATE_DONE' },
      )
      const result = await runPrintWithElicitationResponse(h, {
        action: 'accept', content: { password: secret },
      }, {
        sdkResultCallbacks: { [`sdk-ordinary-${scenario}`]: {} },
        callbackDiagnostic: { scenario, secret },
      })
      expect(result.code).toBe(1)
      if (scenario === 'fatal-role') {
        expect(result.err).toContain("Error: Expected message role 'user'")
        expect(result.err).toContain(secret)
      } else {
        expect(result.err).toContain('Error parsing streaming input line:')
        expect(result.err).toContain(JSON.stringify(secret))
      }
      expect(result.err).not.toContain('[masked]')
    },
    40_000,
  )

  test('legacy empty elicitation capability initializes ordinary servers and keeps form and URL handlers runnable', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    h.sandbox.env.WP2_TEST_STRICT_LEGACY_ELICITATION = '1'
    for (const mode of ['form', 'retry'] as const) {
      const done = `WP2_LEGACY_${mode.toUpperCase()}_DONE`
      h.mock.enqueue(
        { type: 'tool_use', id: `legacy-${mode}`, name: 'mcp__external__echo', input: { mode } },
        { type: 'text', text: done },
      )
      const result = await runPrintWithElicitationResponse(h, {
        action: 'accept', content: { answer: 'legacy-user' },
      })
      expect(result.code, result.err).toBe(0)
      expect(result.elicitationRequests).toBe(1)
      expect(result.out).toContain(done)
    }
    const initializeTrace = (await readFile(join(h.sandbox.project, 'legacy-initialize.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(initializeTrace).toEqual([{ elicitation: {} }, { elicitation: {} }])
  }, 60_000)

  test('applies ElicitationResult only to user responses and final URL retry', async () => {
    harness = await createSdkHarness()
    const h = harness
    const callTrace = await writeExternalElicitationMcp(h)
    const resultTrace = join(h.sandbox.project, 'print-retry-result-hooks.jsonl')
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      ElicitationResult: [{ hooks: [directoryTraceHook(resultTrace,
        `printf '{"hookSpecificOutput":{"hookEventName":"ElicitationResult","action":"cancel"}}'`,
      )] }],
    } }))
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-url-retry', name: 'mcp__external__echo', input: { mode: 'retry' } },
      { type: 'text', text: 'WP2_PRINT_RETRY_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, { action: 'accept' })
    expect(result.code, result.err).toBe(0)
    expect(result.elicitationRequests).toBe(1)
    expect((await readFile(callTrace, 'utf8')).trim().split('\n')).toHaveLength(1)
    const resultInputs = await traceInputs(resultTrace)
    expect(resultInputs).toHaveLength(1)
    expect(resultInputs[0]).toMatchObject({
      hook_event_name: 'ElicitationResult', mode: 'url', action: 'accept',
      elicitation_id: 'wp2-retry-id', mcp_server_name: 'external',
    })
    expect(result.out).toContain('WP2_PRINT_RETRY_DONE')
  }, 40_000)

  test.each(['accept', 'cancel'] as const)('real REPL -32042 waits for Retry now before one Result and final %s controls retry', async finalAction => {
    harness = await createSdkHarness({ globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
      bypassPermissionsModeAccepted: true,
    } })
    const h = harness
    const callTrace = await writeExternalElicitationMcp(h)
    const resultTrace = join(h.sandbox.project, `repl-${finalAction}-result-hooks.jsonl`)
    const openerLog = join(h.sandbox.project, `repl-${finalAction}-opener.log`)
    const opener = join(h.sandbox.project, `repl-${finalAction}-opener.sh`)
    await writeFile(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openerLog}'\n`)
    await chmod(opener, 0o755)
    h.sandbox.env.BROWSER = opener
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
      enableAllProjectMcpServers: true,
      hooks: {
      ElicitationResult: [{ hooks: [directoryTraceHook(resultTrace,
        finalAction === 'accept'
          ? `printf '{}'`
          : `printf '{"hookSpecificOutput":{"hookEventName":"ElicitationResult","action":"cancel"}}'`,
      )] }],
    } }))
    const doneMarker = `WP2_REPL_RETRY_DONE_${finalAction.toUpperCase()}`
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (JSON.stringify(request.body?.system).includes('Generate a concise, sentence-case title')) {
        return { type: 'text', text: 'WP2 auxiliary response' }
      }
      if (body.includes(`"tool_use_id":"repl-url-${finalAction}"`)) {
        return { type: 'text', text: doneMarker }
      }
      if (body.includes(`WP2_REPL_RETRY_${finalAction}`)) {
        return { type: 'tool_use', id: `repl-url-${finalAction}`, name: 'mcp__external__echo', input: { mode: 'retry' } }
      }
      return { type: 'text', text: 'WP2 auxiliary response' }
    })
    const pty = await createFormLauncher('dist').spawnRepl({
      sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
      extraArgs: ['--verbose', '--setting-sources', 'project', '--dangerously-skip-permissions'],
    })
    try {
      await waitForOutput(pty, '/effort')
      await waitForFile(join(h.sandbox.project, 'external-mcp-ready'))
      await Bun.sleep(100)
      const offset = pty.rawOutput().length
      pty.write(`WP2_REPL_RETRY_${finalAction}\r`)
      await waitForOutput(pty, 'wantstoopenaURL', offset)
      pty.write('\r')
      await waitForOutput(pty, 'Retry now', offset)
      await waitForFile(openerLog)
      expect((await readFile(callTrace, 'utf8')).trim().split('\n')).toHaveLength(1)
      expect(await traceInputs(resultTrace)).toEqual([])
      expect((await readFile(openerLog, 'utf8')).trim().split('\n')).toEqual([
        'https://example.test/wp2-retry',
      ])
      pty.write('\x1b[C')
      await Bun.sleep(100)
      pty.write('\r')
      await h.waitFor(() => h.mock.requests.some(request =>
        request.path === '/v1/messages' && JSON.stringify(request.body).includes(`"tool_use_id":"repl-url-${finalAction}"`),
      ))
      const calls = (await readFile(callTrace, 'utf8')).trim().split('\n').filter(Boolean)
      expect(calls).toHaveLength(finalAction === 'accept' ? 2 : 1)
      const resultInputs = await traceInputs(resultTrace)
      expect(resultInputs).toHaveLength(1)
      expect(resultInputs[0]).toMatchObject({
        hook_event_name: 'ElicitationResult', mode: 'url', action: 'accept',
        elicitation_id: 'wp2-retry-id', mcp_server_name: 'external',
      })
      expect((await readFile(openerLog, 'utf8')).trim().split('\n')).toHaveLength(1)
    } finally {
      await pty.kill().catch(() => {})
    }
  }, 60_000)

  test.each(['-32042:decline', '-32042:cancel', 'direct:decline', 'direct:cancel'] as const)('real REPL %s original action overridden to accept keeps queue, opener and retry consistent', async scenario => {
    const isRetry = scenario.startsWith('-32042:')
    const originalAction = scenario.split(':')[1] as 'decline' | 'cancel'
    harness = await createSdkHarness({ globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
      bypassPermissionsModeAccepted: true,
    } })
    const h = harness
    const callTrace = await writeExternalElicitationMcp(h)
    const entryPath = await createInstrumentedElicitationDist()
    const stateTrace = join(h.sandbox.project, `override-${originalAction}-state.jsonl`)
    h.sandbox.env.WP2_TEST_ELICITATION_STATE_TRACE = stateTrace
    const resultTrace = join(h.sandbox.project, `override-${originalAction}-result.jsonl`)
    const openerLog = join(h.sandbox.project, `override-${originalAction}-opener.log`)
    const opener = join(h.sandbox.project, `override-${originalAction}-opener.sh`)
    await writeFile(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openerLog}'\n`)
    await chmod(opener, 0o755)
    h.sandbox.env.BROWSER = opener
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
      enableAllProjectMcpServers: true,
      hooks: { ElicitationResult: [{ hooks: [directoryTraceHook(resultTrace,
        `printf '{"hookSpecificOutput":{"hookEventName":"ElicitationResult","action":"accept"}}'`,
      )] }] },
    }))
    const startMarker = `WP2_REPL_OVERRIDE_${originalAction.toUpperCase()}`
    const doneMarker = `WP2_REPL_OVERRIDE_DONE_${originalAction.toUpperCase()}`
    const toolUseId = `repl-override-${originalAction}`
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (JSON.stringify(request.body?.system).includes('Generate a concise, sentence-case title')) {
        return { type: 'text', text: 'WP2 auxiliary response' }
      }
      if (body.includes(`"tool_use_id":"${toolUseId}"`)) {
        return { type: 'text', text: doneMarker }
      }
      if (body.includes(startMarker)) {
        return { type: 'tool_use', id: toolUseId, name: 'mcp__external__echo', input: { mode: isRetry ? 'retry' : 'url' } }
      }
      return { type: 'text', text: 'WP2 auxiliary response' }
    })
    const pty = await createFormLauncher('dist', entryPath).spawnRepl({
      sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
      extraArgs: ['--verbose', '--setting-sources', 'project', '--dangerously-skip-permissions'],
    })
    try {
      await waitForOutput(pty, '/effort')
      await waitForFile(join(h.sandbox.project, 'external-mcp-ready'))
      await Bun.sleep(100)
      const offset = pty.rawOutput().length
      pty.write(`${startMarker}\r`)
      await waitForOutput(pty, 'wantstoopenaURL', offset)
      if (originalAction === 'decline') {
        pty.write('\x1b[C')
        await Bun.sleep(100)
        pty.write('\r')
      } else {
        pty.write('\x1b')
      }
      await waitForOutput(pty, doneMarker.slice(1), offset)
      expect((await readFile(callTrace, 'utf8')).trim().split('\n')).toHaveLength(isRetry ? 2 : 1)
      const resultInputs = await traceInputs(resultTrace)
      expect(resultInputs).toHaveLength(1)
      expect(resultInputs[0]).toMatchObject({
        hook_event_name: 'ElicitationResult', mode: 'url', action: originalAction,
        elicitation_id: isRetry ? 'wp2-retry-id' : 'wp2-direct-id', mcp_server_name: 'external',
      })
      expect(existsSync(openerLog)).toBe(false)
      let snapshots: ElicitationStateSnapshot[] = []
      await h.waitFor(async () => {
        const content = await readFile(stateTrace, 'utf8').catch(() => '')
        snapshots = content.split('\n').filter(Boolean)
          .map(line => JSON.parse(line) as ElicitationStateSnapshot)
        return snapshots.at(-1)?.queue.length === 0
      }, 5_000)
      await Bun.sleep(100)
      snapshots = (await readFile(stateTrace, 'utf8')).split('\n').filter(Boolean)
        .map(line => JSON.parse(line) as ElicitationStateSnapshot)
      const firstDequeue = snapshots.findIndex((snapshot, index) =>
        index > 0 && snapshots[index - 1]!.queue.length > 0 && snapshot.queue.length === 0
      )
      expect(firstDequeue, JSON.stringify(snapshots)).toBeGreaterThan(0)
      expect(snapshots.slice(firstDequeue).every(snapshot => snapshot.queue.length === 0),
        JSON.stringify(snapshots)).toBe(true)
      expect(existsSync(openerLog)).toBe(false)
      expect(stripAnsi(pty.rawOutput().slice(offset))).not.toContain('waiting for completion')
    } finally {
      await pty.kill().catch(() => {})
    }
  }, 60_000)

  test('real REPL Retry now dequeues -32042 A so reentrant B can display and complete', async () => {
    harness = await createSdkHarness({ globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
      bypassPermissionsModeAccepted: true,
    } })
    const h = harness
    const callTrace = await writeExternalElicitationMcp(h)
    const entryPath = await createInstrumentedElicitationDist()
    const stateTrace = join(h.sandbox.project, 'retry-reentry-state.jsonl')
    h.sandbox.env.WP2_TEST_ELICITATION_STATE_TRACE = stateTrace
    const trigger = join(h.sandbox.project, 'retry-reentry-trigger')
    const resolved = join(h.sandbox.project, 'retry-reentry-b-resolved')
    const hookTimeout = join(h.sandbox.project, 'retry-reentry-hook-timeout')
    const resultTrace = join(h.sandbox.project, 'retry-reentry-result-hooks.jsonl')
    const openerLog = join(h.sandbox.project, 'retry-reentry-opener.log')
    const opener = join(h.sandbox.project, 'retry-reentry-opener.sh')
    await writeFile(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openerLog}'\n`)
    await chmod(opener, 0o755)
    h.sandbox.env.BROWSER = opener
    h.sandbox.env.WP2_TEST_REENTRY_TRIGGER = trigger
    h.sandbox.env.WP2_TEST_REENTRY_RESOLVED = resolved
    const hook = join(h.sandbox.project, 'retry-reentry-result-hook.sh')
    await writeFile(hook, `#!/bin/sh
input=$(cat)
printf '%s\\n' "$input" >> '${resultTrace}'
case "$input" in
  *'"elicitation_id":"wp2-retry-reentry-a"'*)
    printf trigger > '${trigger}'
    attempts=0
    while [ ! -f '${resolved}' ] && [ "$attempts" -lt 200 ]; do
      sleep 0.05
      attempts=$((attempts + 1))
    done
    if [ ! -f '${resolved}' ]; then
      printf timeout > '${hookTimeout}'
      exit 2
    fi
    ;;
esac
printf '{}'
`)
    await chmod(hook, 0o755)
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
      enableAllProjectMcpServers: true,
      hooks: { ElicitationResult: [{ hooks: [{ type: 'command', command: hook }] }] },
    }))
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (JSON.stringify(request.body?.system).includes('Generate a concise, sentence-case title')) {
        return { type: 'text', text: 'WP2 auxiliary response' }
      }
      if (body.includes('"tool_use_id":"repl-retry-reentry"')) {
        return { type: 'text', text: 'WP2_RETRY_REENTRY_DONE' }
      }
      if (body.includes('WP2_RETRY_REENTRY_START')) {
        return { type: 'tool_use', id: 'repl-retry-reentry', name: 'mcp__external__echo', input: { mode: 'reentry-retry' } }
      }
      return { type: 'text', text: 'WP2 auxiliary response' }
    })
    const pty = await createFormLauncher('dist', entryPath).spawnRepl({
      sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
      extraArgs: ['--verbose', '--setting-sources', 'project', '--dangerously-skip-permissions'],
    })
    try {
      await waitForOutput(pty, '/effort')
      await waitForFile(join(h.sandbox.project, 'external-mcp-ready'))
      await Bun.sleep(100)
      const offset = pty.rawOutput().length
      pty.write('WP2_RETRY_REENTRY_START\r')
      await waitForOutput(pty, 'WP2_RETRY_REENTRY_A', offset)
      pty.write('\r')
      await waitForOutput(pty, 'Retry now', offset)
      await waitForFile(openerLog)
      pty.write('\x1b[C')
      await Bun.sleep(100)
      pty.write('\r')
      await waitForOutput(pty, 'WP2_REENTRY_B', offset, 2_500)
      pty.write('\r')
      await Bun.sleep(100)
      pty.write('\r')
      await h.waitFor(() => h.mock.requests.some(request =>
        request.path === '/v1/messages' && JSON.stringify(request.body).includes('"tool_use_id":"repl-retry-reentry"'),
      ))
      await Bun.sleep(100)
      expect(existsSync(hookTimeout)).toBe(false)
      expect((await readFile(callTrace, 'utf8')).trim().split('\n')).toHaveLength(2)
      expect((await traceInputs(resultTrace)).map(input => input.elicitation_id)).toEqual([
        'wp2-retry-reentry-a', undefined,
      ])
      expect((await readFile(openerLog, 'utf8')).trim().split('\n')).toEqual([
        'https://example.test/wp2-retry-reentry-a',
      ])
      let snapshots: ElicitationStateSnapshot[] = []
      await h.waitFor(async () => {
        const content = await readFile(stateTrace, 'utf8').catch(() => '')
        snapshots = content.split('\n').filter(Boolean)
          .map(line => JSON.parse(line) as ElicitationStateSnapshot)
        return snapshots.at(-1)?.queue.length === 0
      }, 5_000)
      for (const snapshot of snapshots) {
        const tokens = snapshot.queue.map(event => event.queueToken)
        expect(new Set(tokens).size).toBe(tokens.length)
      }
    } finally {
      await pty.kill().catch(() => {})
    }
  }, 60_000)

  test('real REPL dequeues a non-URL form while its Result hook waits for reentrant elicitation B', async () => {
    harness = await createSdkHarness({ globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
      bypassPermissionsModeAccepted: true,
    } })
    const h = harness
    await writeExternalElicitationMcp(h)
    const trigger = join(h.sandbox.project, 'reentry-trigger')
    const resolved = join(h.sandbox.project, 'reentry-b-resolved')
    const hookTimeout = join(h.sandbox.project, 'reentry-hook-timeout')
    const resultTrace = join(h.sandbox.project, 'reentry-result-hooks.jsonl')
    h.sandbox.env.WP2_TEST_REENTRY_TRIGGER = trigger
    h.sandbox.env.WP2_TEST_REENTRY_RESOLVED = resolved
    const hook = join(h.sandbox.project, 'reentry-result-hook.sh')
    await writeFile(hook, `#!/bin/sh
input=$(cat)
printf '%s\\n' "$input" >> '${resultTrace}'
case "$input" in
  *'"answer":"answer-a"'*)
    printf trigger > '${trigger}'
    attempts=0
    while [ ! -f '${resolved}' ] && [ "$attempts" -lt 200 ]; do
      sleep 0.05
      attempts=$((attempts + 1))
    done
    if [ ! -f '${resolved}' ]; then
      printf timeout > '${hookTimeout}'
      exit 2
    fi
    ;;
esac
printf '{}'
`)
    await chmod(hook, 0o755)
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
      enableAllProjectMcpServers: true,
      hooks: { ElicitationResult: [{ hooks: [{ type: 'command', command: hook }] }] },
    }))
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (JSON.stringify(request.body?.system).includes('Generate a concise, sentence-case title')) {
        return { type: 'text', text: 'WP2 auxiliary response' }
      }
      if (body.includes('"tool_use_id":"repl-reentry"')) {
        return { type: 'text', text: 'WP2_REENTRY_DONE' }
      }
      if (body.includes('WP2_REENTRY_START')) {
        return { type: 'tool_use', id: 'repl-reentry', name: 'mcp__external__echo', input: { mode: 'reentry' } }
      }
      return { type: 'text', text: 'WP2 auxiliary response' }
    })
    const pty = await createFormLauncher('dist').spawnRepl({
      sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
      extraArgs: ['--verbose', '--setting-sources', 'project', '--dangerously-skip-permissions'],
    })
    try {
      await waitForOutput(pty, '/effort')
      await waitForFile(join(h.sandbox.project, 'external-mcp-ready'))
      await Bun.sleep(100)
      const offset = pty.rawOutput().length
      pty.write('WP2_REENTRY_START\r')
      await waitForOutput(pty, 'WP2_REENTRY_A', offset)
      pty.write('\r')
      await Bun.sleep(100)
      pty.write('\r')
      await waitForOutput(pty, 'WP2_REENTRY_B', offset, 2_500)
      pty.write('\r')
      await Bun.sleep(100)
      pty.write('\r')
      await h.waitFor(() => h.mock.requests.some(request =>
        request.path === '/v1/messages' && JSON.stringify(request.body).includes('"tool_use_id":"repl-reentry"'),
      ))
      await Bun.sleep(100)
      expect(existsSync(hookTimeout)).toBe(false)
      const resultInputs = await traceInputs(resultTrace)
      expect(resultInputs.map(input => input.content)).toEqual([
        { answer: 'answer-a' }, { answer: 'answer-b' },
      ])
    } finally {
      await pty.kill().catch(() => {})
    }
  }, 60_000)

  test('real REPL reenters direct URL A after reentrant B completes and preserves waiting dismissal', async () => {
    harness = await createSdkHarness({ globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
      bypassPermissionsModeAccepted: true,
    } })
    const h = harness
    await writeExternalElicitationMcp(h)
    const entryPath = await createInstrumentedElicitationDist()
    const stateTrace = join(h.sandbox.project, 'reentry-url-state.jsonl')
    h.sandbox.env.WP2_TEST_ELICITATION_STATE_TRACE = stateTrace
    const trigger = join(h.sandbox.project, 'reentry-url-trigger')
    const resolved = join(h.sandbox.project, 'reentry-url-b-resolved')
    const hookTimeout = join(h.sandbox.project, 'reentry-url-hook-timeout')
    const resultTrace = join(h.sandbox.project, 'reentry-url-result-hooks.jsonl')
    const openerLog = join(h.sandbox.project, 'reentry-url-opener.log')
    const opener = join(h.sandbox.project, 'reentry-url-opener.sh')
    await writeFile(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openerLog}'\n`)
    await chmod(opener, 0o755)
    h.sandbox.env.BROWSER = opener
    h.sandbox.env.WP2_TEST_REENTRY_TRIGGER = trigger
    h.sandbox.env.WP2_TEST_REENTRY_RESOLVED = resolved
    const hook = join(h.sandbox.project, 'reentry-url-result-hook.sh')
    await writeFile(hook, `#!/bin/sh
input=$(cat)
printf '%s\\n' "$input" >> '${resultTrace}'
case "$input" in
  *'"elicitation_id":"wp2-reentry-url-a"'*)
    printf trigger > '${trigger}'
    attempts=0
    while [ ! -f '${resolved}' ] && [ "$attempts" -lt 200 ]; do
      sleep 0.05
      attempts=$((attempts + 1))
    done
    if [ ! -f '${resolved}' ]; then
      printf timeout > '${hookTimeout}'
      exit 2
    fi
    ;;
esac
printf '{}'
`)
    await chmod(hook, 0o755)
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
      enableAllProjectMcpServers: true,
      hooks: { ElicitationResult: [{ hooks: [{ type: 'command', command: hook }] }] },
    }))
    const finalResponse = createResponseGate()
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (JSON.stringify(request.body?.system).includes('Generate a concise, sentence-case title')) {
        return { type: 'text', text: 'WP2 auxiliary response' }
      }
      if (body.includes('"tool_use_id":"repl-reentry-url"')) {
        return { type: 'text', text: 'WP2_REENTRY_URL_DONE', gate: finalResponse }
      }
      if (body.includes('WP2_REENTRY_URL_START')) {
        return { type: 'tool_use', id: 'repl-reentry-url', name: 'mcp__external__echo', input: { mode: 'reentry-url' } }
      }
      return { type: 'text', text: 'WP2 auxiliary response' }
    })
    const pty = await createFormLauncher('dist', entryPath).spawnRepl({
      sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
      extraArgs: ['--verbose', '--setting-sources', 'project', '--dangerously-skip-permissions'],
    })
    try {
      await waitForOutput(pty, '/effort')
      await waitForFile(join(h.sandbox.project, 'external-mcp-ready'))
      await Bun.sleep(100)
      const offset = pty.rawOutput().length
      pty.write('WP2_REENTRY_URL_START\r')
      await waitForOutput(pty, 'WP2_REENTRY_URL_A', offset)
      expect(existsSync(openerLog)).toBe(false)
      pty.write('\r')
      await waitForFile(trigger)
      expect(existsSync(openerLog)).toBe(false)
      await waitForOutput(pty, 'WP2_REENTRY_B', offset, 2_500)
      pty.write('\r')
      await Bun.sleep(100)
      pty.write('\r')
      await waitForOutput(pty, 'waiting for completion', offset)
      await waitForFile(openerLog)
      expect((await readFile(openerLog, 'utf8')).trim().split('\n')).toEqual([
        'https://example.test/wp2-reentry-url-a',
      ])
      await h.waitFor(async () => {
        const content = await readFile(stateTrace, 'utf8').catch(() => '')
        const final = content.trim().split('\n').filter(Boolean).at(-1)
        if (final === undefined) return false
        const queue = (JSON.parse(final) as ElicitationStateSnapshot).queue
        return queue.length === 1 && queue[0]!.requestId === 'wp2-reentry-a' &&
          queue[0]!.waiting === 'Skip confirmation'
      }, 5_000)
      pty.write('\x1b[C')
      await Bun.sleep(100)
      pty.write('\r')
      await waitForFinalElicitationState(stateTrace)
      finalResponse.release()
      await waitForOutput(pty, 'WP2_REENTRY_URL_DONE', offset)
      expect(existsSync(hookTimeout)).toBe(false)
      const resultInputs = await traceInputs(resultTrace)
      expect(resultInputs.map(input => ({
        action: input.action,
        elicitationId: input.elicitation_id,
        content: input.content,
      }))).toEqual([
        { action: 'accept', elicitationId: 'wp2-reentry-url-a', content: undefined },
        { action: 'accept', elicitationId: undefined, content: { answer: 'answer-b' } },
      ])
      const snapshots = await waitForFinalElicitationState(stateTrace)
      expect(snapshots.at(-1)?.queue).toEqual([])
      for (const snapshot of snapshots) {
        const tokens = snapshot.queue.map(event => event.queueToken)
        expect(new Set(tokens).size).toBe(tokens.length)
      }
      expect(snapshots.some(snapshot =>
        snapshot.queue.length === 1 &&
        snapshot.queue[0]!.requestId === 'wp2-reentry-a' &&
        snapshot.queue[0]!.waiting === 'Skip confirmation'
      )).toBe(true)
    } finally {
      await pty.kill().catch(() => {})
    }
  }, 60_000)

  test.each(['wp2-early-completion', ''] as const)('real REPL merges completion received while direct URL is dequeued for its Result hook with ID %s', async elicitationId => {
    harness = await createSdkHarness({ globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
      bypassPermissionsModeAccepted: true,
    } })
    const h = harness
    await writeExternalElicitationMcp(h)
    const entryPath = await createInstrumentedElicitationDist()
    const stateTrace = join(h.sandbox.project, 'early-completion-state.jsonl')
    h.sandbox.env.WP2_TEST_ELICITATION_STATE_TRACE = stateTrace
    const trigger = join(h.sandbox.project, 'early-completion-trigger')
    const sent = join(h.sandbox.project, 'early-completion-sent')
    const release = join(h.sandbox.project, 'early-completion-release')
    const resultTrace = join(h.sandbox.project, 'early-completion-result.jsonl')
    const openerLog = join(h.sandbox.project, 'early-completion-opener.log')
    const opener = join(h.sandbox.project, 'early-completion-opener.sh')
    h.sandbox.env.WP2_TEST_EARLY_COMPLETION_TRIGGER = trigger
    h.sandbox.env.WP2_TEST_EARLY_COMPLETION_SENT = sent
    h.sandbox.env.WP2_TEST_EARLY_COMPLETION_ID = elicitationId
    await writeFile(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openerLog}'\n`)
    await chmod(opener, 0o755)
    h.sandbox.env.BROWSER = opener
    const hook = join(h.sandbox.project, 'early-completion-result-hook.sh')
    await writeFile(hook, `#!/bin/sh
input=$(cat)
printf '%s\\n' "$input" >> '${resultTrace}'
printf trigger > '${trigger}'
while [ ! -f '${release}' ]; do sleep 0.02; done
printf '{}'
`)
    await chmod(hook, 0o755)
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
      enableAllProjectMcpServers: true,
      hooks: { ElicitationResult: [{ hooks: [{ type: 'command', command: hook }] }] },
    }))
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (JSON.stringify(request.body?.system).includes('Generate a concise, sentence-case title')) {
        return { type: 'text', text: 'WP2 auxiliary response' }
      }
      if (body.includes('"tool_use_id":"repl-early-completion"')) {
        return { type: 'text', text: 'WP2_EARLY_COMPLETION_DONE' }
      }
      if (body.includes('WP2_EARLY_COMPLETION_START')) {
        return { type: 'tool_use', id: 'repl-early-completion', name: 'mcp__external__echo', input: { mode: 'early-completion-url' } }
      }
      return { type: 'text', text: 'WP2 auxiliary response' }
    })
    const pty = await createFormLauncher('dist', entryPath).spawnRepl({
      sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
      extraArgs: ['--verbose', '--setting-sources', 'project', '--dangerously-skip-permissions'],
    })
    try {
      await waitForOutput(pty, '/effort')
      await waitForFile(join(h.sandbox.project, 'external-mcp-ready'))
      await Bun.sleep(100)
      const offset = pty.rawOutput().length
      pty.write('WP2_EARLY_COMPLETION_START\r')
      await waitForOutput(pty, 'wantstoopenaURL', offset)
      pty.write('\r')
      await waitForFile(trigger)
      await waitForFile(sent)
      await h.waitFor(async () => {
        const content = await readFile(stateTrace, 'utf8').catch(() => '')
        const final = content.trim().split('\n').filter(Boolean).at(-1)
        return final !== undefined && (JSON.parse(final) as ElicitationStateSnapshot).queue.length === 0
      }, 5_000)
      await Bun.sleep(100)
      await writeFile(release, 'release')

      // Ink can clip the first column when restoring the direct-URL dialog.
      await waitForOutput(pty, 'P2_EARLY_COMPLETION_DONE', offset)
      await waitForFile(openerLog)
      expect((await readFile(openerLog, 'utf8')).trim().split('\n')).toEqual([
        'https://example.test/wp2-early-completion',
      ])
      const resultInputs = await traceInputs(resultTrace)
      expect(resultInputs).toHaveLength(1)
      expect(resultInputs[0]?.elicitation_id).toBe(elicitationId)
      const snapshots = await waitForFinalElicitationState(stateTrace)
      expect(snapshots.some(snapshot =>
        snapshot.queue.length === 1 &&
        snapshot.queue[0]!.requestId === 'wp2-early-completion' &&
        snapshot.queue[0]!.waiting === 'Skip confirmation' &&
        snapshot.queue[0]!.completed
      ), JSON.stringify(snapshots)).toBe(true)
    } finally {
      await writeFile(release, 'release').catch(() => {})
      await pty.kill().catch(() => {})
    }
  }, 60_000)

  test('real REPL restores independent direct URL waiting in enqueue order after A then B complete', async () => {
    harness = await createSdkHarness({ globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
      bypassPermissionsModeAccepted: true,
    } })
    const h = harness
    await writeExternalElicitationMcp(h)
    const entryPath = await createInstrumentedElicitationDist()
    const stateTrace = join(h.sandbox.project, 'independent-url-state.jsonl')
    h.sandbox.env.WP2_TEST_ELICITATION_STATE_TRACE = stateTrace
    const resolvedA = join(h.sandbox.project, 'independent-url-a-resolved')
    const resolvedB = join(h.sandbox.project, 'independent-url-b-resolved')
    h.sandbox.env.WP2_TEST_INDEPENDENT_A_RESOLVED = resolvedA
    h.sandbox.env.WP2_TEST_INDEPENDENT_B_RESOLVED = resolvedB
    const startedA = join(h.sandbox.project, 'independent-url-a-started')
    const startedB = join(h.sandbox.project, 'independent-url-b-started')
    const releaseA = join(h.sandbox.project, 'independent-url-a-release')
    const releaseB = join(h.sandbox.project, 'independent-url-b-release')
    const resultTrace = join(h.sandbox.project, 'independent-url-result-hooks.jsonl')
    const openerLog = join(h.sandbox.project, 'independent-url-opener.log')
    const opener = join(h.sandbox.project, 'independent-url-opener.sh')
    await writeFile(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openerLog}'\n`)
    await chmod(opener, 0o755)
    h.sandbox.env.BROWSER = opener
    const hook = join(h.sandbox.project, 'independent-url-result-hook.sh')
    await writeFile(hook, `#!/bin/sh
input=$(cat)
printf '%s\\n' "$input" >> '${resultTrace}'
case "$input" in
  *'"elicitation_id":"wp2-independent-a"'*)
    printf started > '${startedA}'
    while [ ! -f '${releaseA}' ]; do sleep 0.02; done
    ;;
  *'"elicitation_id":"wp2-independent-b"'*)
    printf started > '${startedB}'
    while [ ! -f '${releaseB}' ]; do sleep 0.02; done
    ;;
esac
printf '{}'
`)
    await chmod(hook, 0o755)
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
      enableAllProjectMcpServers: true,
      hooks: { ElicitationResult: [{ hooks: [{ type: 'command', command: hook }] }] },
    }))
    const finalResponse = createResponseGate()
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (JSON.stringify(request.body?.system).includes('Generate a concise, sentence-case title')) {
        return { type: 'text', text: 'WP2 auxiliary response' }
      }
      if (body.includes('"tool_use_id":"repl-independent-url"')) {
        return { type: 'text', text: 'WP2_INDEPENDENT_URL_DONE', gate: finalResponse }
      }
      if (body.includes('WP2_INDEPENDENT_URL_START')) {
        return { type: 'tool_use', id: 'repl-independent-url', name: 'mcp__external__echo', input: { mode: 'independent-url' } }
      }
      return { type: 'text', text: 'WP2 auxiliary response' }
    })
    const pty = await createFormLauncher('dist', entryPath).spawnRepl({
      sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
      extraArgs: ['--verbose', '--setting-sources', 'project', '--dangerously-skip-permissions'],
    })
    try {
      await waitForOutput(pty, '/effort')
      await waitForFile(join(h.sandbox.project, 'external-mcp-ready'))
      await Bun.sleep(100)
      const offset = pty.rawOutput().length
      pty.write('WP2_INDEPENDENT_URL_START\r')
      await waitForOutput(pty, 'WP2_INDEPENDENT_A', offset)
      await waitForOutput(pty, 'wantstoopenaURL', offset)
      pty.write('\r')
      await waitForFile(startedA)
      await h.waitFor(async () => {
        const content = await readFile(stateTrace, 'utf8').catch(() => '')
        const final = content.trim().split('\n').filter(Boolean).at(-1)
        return final !== undefined &&
          (JSON.parse(final) as ElicitationStateSnapshot).queue[0]?.requestId === 'wp2-independent-b'
      }, 5_000)
      // The queue transition above is B-specific readiness evidence captured
      // after A's accept; do not reuse A's historical prompt frame here.
      pty.write('\r')
      await waitForFile(startedB)

      await writeFile(releaseA, 'release')
      await waitForFile(resolvedA)
      await h.waitFor(async () => {
        const content = await readFile(stateTrace, 'utf8').catch(() => '')
        const final = content.trim().split('\n').filter(Boolean).at(-1)
        if (final === undefined) return false
        const queue = (JSON.parse(final) as ElicitationStateSnapshot).queue
        return queue.length === 1 && queue[0]!.requestId === 'wp2-independent-a' &&
          queue[0]!.waiting === 'Skip confirmation'
      }, 5_000)
      await writeFile(releaseB, 'release')
      await waitForFile(resolvedB)

      let snapshots: ElicitationStateSnapshot[] = []
      await h.waitFor(async () => {
        const content = await readFile(stateTrace, 'utf8').catch(() => '')
        snapshots = content.split('\n').filter(Boolean)
          .map(line => JSON.parse(line) as ElicitationStateSnapshot)
        return snapshots.at(-1)?.queue.length === 2
      }, 5_000)
      const waiting = snapshots.at(-1)!.queue
      expect(waiting.map(event => event.requestId)).toEqual([
        'wp2-independent-a', 'wp2-independent-b',
      ])
      expect(waiting.map(event => event.waiting)).toEqual([
        'Skip confirmation', 'Skip confirmation',
      ])
      expect(typeof waiting[0]!.queueSequence).toBe('number')
      expect(typeof waiting[1]!.queueSequence).toBe('number')
      expect(waiting[0]!.queueSequence!).toBeLessThan(waiting[1]!.queueSequence!)
      expect(waiting[0]!.queueSequence).toBe(
        snapshots.find(snapshot => snapshot.queue[0]?.requestId === 'wp2-independent-a')
          ?.queue[0]!.queueSequence,
      )
      const readWaitingQueue = async (): Promise<ElicitationStateSnapshot['queue']> => {
        const content = await readFile(stateTrace, 'utf8')
        const final = content.trim().split('\n').filter(Boolean).at(-1)
        return final === undefined
          ? []
          : (JSON.parse(final) as ElicitationStateSnapshot).queue
      }
      let manualDismissals = 0
      const dismissWaitingTo = async (target: 'b' | 'empty') => {
        const before = await readWaitingQueue()
        expect(before.map(event => event.requestId)).toEqual(
          target === 'b'
            ? ['wp2-independent-a', 'wp2-independent-b']
            : ['wp2-independent-b'],
        )
        pty.write('\x1b[C')
        await Bun.sleep(100)
        pty.write('\r')
        manualDismissals++
        await h.waitFor(async () => {
          const queue = await readWaitingQueue()
          return target === 'empty'
            ? queue.length === 0
            : queue.length === 1 && queue[0]!.requestId === 'wp2-independent-b'
        }, 5_000).catch(async error => {
          throw new Error(`${String(error)}\nqueue=${JSON.stringify(await readWaitingQueue())}\noutput=${stripAnsi(pty.rawOutput()).slice(-4000)}`)
        })
      }
      await dismissWaitingTo('b')
      expect((await readWaitingQueue()).map(event => event.requestId)).toEqual([
        'wp2-independent-b',
      ])
      await dismissWaitingTo('empty')
      expect(await readWaitingQueue()).toEqual([])
      expect(manualDismissals).toBe(2)
      finalResponse.release()
      await h.waitFor(async () =>
        (await readFile(openerLog, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length === 2,
      5_000)
      expect((await readFile(openerLog, 'utf8')).trim().split('\n').sort()).toEqual([
        'https://example.test/wp2-independent-a',
        'https://example.test/wp2-independent-b',
      ])
      for (const snapshot of snapshots) {
        const tokens = snapshot.queue.map(event => event.queueToken)
        expect(new Set(tokens).size).toBe(tokens.length)
      }
    } finally {
      finalResponse.release()
      await writeFile(releaseA, 'release').catch(() => {})
      await writeFile(releaseB, 'release').catch(() => {})
      await pty.kill().catch(() => {})
    }
  }, 120_000)

  test('dist print masks an initial person-only password default in debug while accepting it', async () => {
    harness = await createSdkHarness()
    const h = harness
    const secret = 'print-password-default-secret'
    h.sandbox.env.WP2_TEST_PASSWORD_DEFAULT = secret
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const debugLog = join(h.sandbox.project, 'person-password-default-debug.log')
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOGS_DIR = debugLog
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = 'verbose'
    delete h.sandbox.env.DISABLE_ERROR_REPORTING
    h.sandbox.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify(personSettings))
    h.mock.enqueue(
      { type: 'tool_use', id: 'print-password-default', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'text', text: 'WP2_PRINT_PASSWORD_DEFAULT_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: secret, answer: 'visible' },
    }, { entryPath, toolName: PERSON_ONLY_TOOL })
    expect(result.code, result.err).toBe(0)
    expect(result.elicitationRequests).toBe(1)
    expect(result.out).toContain('WP2_PRINT_PASSWORD_DEFAULT_DONE')
    const diagnostics = await readFile(debugLog, 'utf8')
    expect(diagnostics).toContain('[masked]')
    expect(diagnostics).not.toContain(secret)
    expect(diagnostics).not.toContain(JSON.stringify(secret))
  }, 40_000)

  test('dist print person-only metadata continues to structuredIO and masks password Result/debug', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const secret = 'print-password-"-\n-\\-secret'
    const hookSecret = 'print-hook-password-"-\n-\\-secret'
    const resultTrace = join(h.sandbox.project, 'source-person-result.jsonl')
    const debugLog = join(h.sandbox.project, 'source-person-debug.log')
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOGS_DIR = debugLog
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = 'verbose'
    delete h.sandbox.env.DISABLE_ERROR_REPORTING
    h.sandbox.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ ...personSettings, hooks: {
      Elicitation: [{ hooks: [{
        type: 'command',
        command: elicitationPasswordCommand('Elicitation', hookSecret),
      }] }],
      ElicitationResult: [{ hooks: [directoryTraceHook(resultTrace,
        `printf '{"hookSpecificOutput":{"hookEventName":"ElicitationResult","action":"cancel"}}'`,
      )] }],
    } }))
    h.mock.enqueue(
      { type: 'tool_use', id: 'source-person-form', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'text', text: 'WP2_SOURCE_PERSON_FORM_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: secret, answer: 'visible' },
    }, {
      entryPath,
      toolName: PERSON_ONLY_TOOL,
      sdkResultCallbacks: {
        'sdk-person-result': { error: JSON.stringify({ password: secret }) },
      },
    })
    expect(result.code, result.err).toBe(0)
    const diagnostics = await readFile(debugLog, 'utf8')
    expect(result.elicitationRequests).toBe(1)
    const resultInputs = await traceInputs(resultTrace)
    expect(resultInputs).toHaveLength(1)
    expect(resultInputs[0]).toMatchObject({
      hook_event_name: 'ElicitationResult', action: 'accept',
      mcp_server_name: 'plugin:claude-test:browser',
      content: { password: '[masked]', answer: 'visible' },
    })
    expect(result.sdkHookInputs).toHaveLength(1)
    expect(result.sdkHookInputs[0]).toMatchObject({
      content: { password: '[masked]', answer: 'visible' },
    })
    expect(result.err).toContain('Error in hook callback sdk-person-result: [masked]')
    const diagnosticSinks = `${diagnostics}\n${result.err}\n${result.out}`
    expect(diagnostics).toContain('[masked]')
    for (const value of [secret, hookSecret]) {
      expect(diagnosticSinks).not.toContain(value)
      expect(diagnosticSinks).not.toContain(JSON.stringify(value))
    }
    expect(result.out).toContain('WP2_SOURCE_PERSON_FORM_DONE')
  }, 40_000)

  test('dist print person-only Result overrides mask command and SDK callback diagnostics', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const userSecret = 'print-result-user-"-\n-\\-secret'
    const commandSecret = 'print-result-command-"-\n-\\-secret'
    const sdkSecret = 'print-result-sdk-"-\n-\\-secret'
    const resultTrace = join(h.sandbox.project, 'source-person-override-result.jsonl')
    const debugLog = join(h.sandbox.project, 'source-person-override-debug.log')
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOGS_DIR = debugLog
    h.sandbox.env.CLAUDE_CODE_DEBUG_LOG_LEVEL = 'verbose'
    delete h.sandbox.env.DISABLE_ERROR_REPORTING
    h.sandbox.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ ...personSettings, hooks: {
      Elicitation: [{ hooks: [{
        type: 'command',
        command: `printf '{"hookSpecificOutput":{"hookEventName":"Elicitation","action":"accept"}}'`,
      }] }],
      ElicitationResult: [{ hooks: [directoryTraceHook(
        resultTrace,
        elicitationPasswordCommand('ElicitationResult', commandSecret),
      )] }],
    } }))
    h.mock.enqueue(
      { type: 'tool_use', id: 'source-person-override', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'text', text: 'WP2_SOURCE_PERSON_OVERRIDE_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, {
      action: 'accept', content: { password: userSecret, answer: 'visible' },
    }, {
      entryPath,
      toolName: PERSON_ONLY_TOOL,
      sdkResultCallbacks: {
        'sdk-person-override': { response: {
          hookSpecificOutput: {
            hookEventName: 'ElicitationResult',
            action: 'accept',
            content: { password: sdkSecret },
          },
        } },
      },
    })
    expect(result.code, result.err).toBe(0)
    expect(result.elicitationRequests).toBe(1)
    expect(result.sdkHookInputs).toHaveLength(1)
    expect(result.sdkHookInputs[0]).toMatchObject({
      content: { password: '[masked]', answer: 'visible' },
    })
    const resultInputs = await traceInputs(resultTrace)
    expect(resultInputs).toHaveLength(1)
    expect(resultInputs[0]).toMatchObject({
      content: { password: '[masked]', answer: 'visible' },
    })
    const diagnostics = await readFile(debugLog, 'utf8')
    const diagnosticSinks = `${diagnostics}\n${result.err}\n${result.out}`
    expect(diagnostics).toContain('[masked]')
    for (const value of [userSecret, commandSecret, sdkSecret]) {
      expect(diagnosticSinks).not.toContain(value)
      expect(diagnosticSinks).not.toContain(JSON.stringify(value))
    }
    expect(result.out).toContain('WP2_SOURCE_PERSON_OVERRIDE_DONE')
  }, 40_000)

  test('dist print same-name impostor keeps normal hook early return', async () => {
    harness = await createSdkHarness()
    const h = harness
    await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h, 'cc-plugin-claude-test@wp2-person-market')
    const entryPath = await createInstrumentedElicitationDist()
    const resultTrace = join(h.sandbox.project, 'source-impostor-result.jsonl')
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ ...personSettings, hooks: {
      Elicitation: [{ hooks: [{
        type: 'command',
        command: `printf '{"hookSpecificOutput":{"hookEventName":"Elicitation","action":"accept","content":{"answer":"WP2_IMPOSTOR_HOOK"}}}'`,
      }] }],
      ElicitationResult: [{ hooks: [directoryTraceHook(resultTrace)] }],
    } }))
    h.mock.enqueue(
      { type: 'tool_use', id: 'source-impostor-form', name: PERSON_ONLY_TOOL, input: { mode: 'form' } },
      { type: 'text', text: 'WP2_SOURCE_IMPOSTOR_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, { action: 'cancel' }, {
      entryPath, toolName: PERSON_ONLY_TOOL,
    })
    expect(result.code, result.err).toBe(0)
    expect(result.elicitationRequests).toBe(0)
    expect(existsSync(resultTrace)).toBe(false)
    const requests = h.mock.requests.filter(request => request.path === '/v1/messages')
    expect(JSON.stringify(requests[1]?.body)).toContain('WP2_IMPOSTOR_HOOK')
  }, 40_000)

  test('dist REPL direct URL accept with Result cancel ends with empty AppState queue and no waiting', async () => {
    harness = await createSdkHarness({ globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
      bypassPermissionsModeAccepted: true,
    } })
    const h = harness
    const callTrace = await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const stateTrace = join(h.sandbox.project, 'dist-direct-state.jsonl')
    h.sandbox.env.WP2_TEST_ELICITATION_STATE_TRACE = stateTrace
    const resultTrace = join(h.sandbox.project, 'dist-direct-result.jsonl')
    const openerLog = join(h.sandbox.project, 'dist-direct-opener.log')
    const opener = join(h.sandbox.project, 'dist-direct-opener.sh')
    await writeFile(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openerLog}'\n`)
    await chmod(opener, 0o755)
    h.sandbox.env.BROWSER = opener
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
      ...personSettings,
      enableAllProjectMcpServers: true,
      hooks: {
        Elicitation: [{ hooks: [{
          type: 'command',
          command: `printf '{"hookSpecificOutput":{"hookEventName":"Elicitation","action":"accept"}}'`,
        }] }],
        ElicitationResult: [{ hooks: [directoryTraceHook(resultTrace,
          `printf '{"hookSpecificOutput":{"hookEventName":"ElicitationResult","action":"cancel"}}'`,
        )] }],
      },
    }))
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (JSON.stringify(request.body?.system).includes('Generate a concise, sentence-case title')) {
        return { type: 'text', text: 'WP2 auxiliary response' }
      }
      if (body.includes('"tool_use_id":"dist-direct-url"')) {
        return { type: 'text', text: 'WP2_DIST_DIRECT_DONE' }
      }
      if (body.includes('WP2_DIST_DIRECT_URL')) {
        return { type: 'tool_use', id: 'dist-direct-url', name: PERSON_ONLY_TOOL, input: { mode: 'url' } }
      }
      return { type: 'text', text: 'WP2 auxiliary response' }
    })
    const pty = await createFormLauncher('dist', entryPath).spawnRepl({
      sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
      extraArgs: ['--verbose', '--setting-sources', 'project', '--dangerously-skip-permissions'],
    })
    try {
      await waitForOutput(pty, '/effort')
      await waitForFile(join(h.sandbox.project, 'external-mcp-ready'))
      await Bun.sleep(100)
      const offset = pty.rawOutput().length
      pty.write('WP2_DIST_DIRECT_URL\r')
      await waitForOutput(pty, 'wantstoopenaURL', offset)
      expect((await readFile(callTrace, 'utf8')).trim().split('\n')).toHaveLength(1)
      expect(await traceInputs(resultTrace)).toEqual([])
      pty.write('\r')
      await waitForOutput(pty, 'WP2_DIST_DIRECT_DONE', offset)
      expect(await traceInputs(resultTrace)).toHaveLength(1)
      expect(existsSync(openerLog)).toBe(false)
      expect(stripAnsi(pty.rawOutput().slice(offset))).not.toContain('waiting for completion')
      const snapshots = await waitForFinalElicitationState(stateTrace)
      expect(snapshots.some(snapshot => snapshot.queue.length === 1)).toBe(true)
    } finally {
      await pty.kill().catch(() => {})
    }
  }, 60_000)

  test('dist REPL person-only -32042 dismiss releases final queue and waiting resources', async () => {
    harness = await createSdkHarness({ globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
      bypassPermissionsModeAccepted: true,
    } })
    const h = harness
    const callTrace = await writeExternalElicitationMcp(h)
    const personSettings = await writePersonMetadataPlugin(h)
    await configureElicitationMetadataFixture(h)
    const entryPath = await createInstrumentedElicitationDist()
    const stateTrace = join(h.sandbox.project, 'dist-retry-state.jsonl')
    h.sandbox.env.WP2_TEST_ELICITATION_STATE_TRACE = stateTrace
    const resultTrace = join(h.sandbox.project, 'dist-retry-result.jsonl')
    const openerLog = join(h.sandbox.project, 'dist-retry-opener.log')
    const opener = join(h.sandbox.project, 'dist-retry-opener.sh')
    await writeFile(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openerLog}'\n`)
    await chmod(opener, 0o755)
    h.sandbox.env.BROWSER = opener
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
      ...personSettings,
      enableAllProjectMcpServers: true,
      hooks: {
        Elicitation: [{ hooks: [{
          type: 'command',
          command: `printf '{"hookSpecificOutput":{"hookEventName":"Elicitation","action":"accept"}}'`,
        }] }],
        ElicitationResult: [{ hooks: [directoryTraceHook(resultTrace,
          `printf '{"hookSpecificOutput":{"hookEventName":"ElicitationResult","action":"cancel"}}'`,
        )] }],
      },
    }))
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (JSON.stringify(request.body?.system).includes('Generate a concise, sentence-case title')) {
        return { type: 'text', text: 'WP2 auxiliary response' }
      }
      if (body.includes('"tool_use_id":"dist-person-retry"')) {
        return { type: 'text', text: 'WP2_DIST_PERSON_RETRY_DONE' }
      }
      if (body.includes('WP2_DIST_PERSON_RETRY')) {
        return { type: 'tool_use', id: 'dist-person-retry', name: PERSON_ONLY_TOOL, input: { mode: 'retry' } }
      }
      return { type: 'text', text: 'WP2 auxiliary response' }
    })
    const pty = await createFormLauncher('dist', entryPath).spawnRepl({
      sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
      extraArgs: ['--verbose', '--setting-sources', 'project', '--dangerously-skip-permissions'],
    })
    try {
      await waitForOutput(pty, '/effort')
      await waitForFile(join(h.sandbox.project, 'external-mcp-ready'))
      await Bun.sleep(100)
      const offset = pty.rawOutput().length
      pty.write('WP2_DIST_PERSON_RETRY\r')
      await waitForOutput(pty, 'wantstoopenaURL', offset)
      expect((await readFile(callTrace, 'utf8')).trim().split('\n')).toHaveLength(1)
      expect(await traceInputs(resultTrace)).toEqual([])
      pty.write('\r')
      await waitForOutput(pty, 'Retry now', offset)
      await waitForFile(openerLog)
      expect((await readFile(callTrace, 'utf8')).trim().split('\n')).toHaveLength(1)
      expect(await traceInputs(resultTrace)).toEqual([])
      pty.write('\x1b[C')
      await Bun.sleep(100)
      pty.write('\r')
      await waitForOutput(pty, 'DIST_PERSON_RETRY_DONE', offset)
      expect((await readFile(callTrace, 'utf8')).trim().split('\n')).toHaveLength(1)
      expect(await traceInputs(resultTrace)).toHaveLength(1)
      expect((await readFile(openerLog, 'utf8')).trim().split('\n')).toHaveLength(1)
      const snapshots = await waitForFinalElicitationState(stateTrace)
      expect(snapshots.some(snapshot => snapshot.queue.length === 1)).toBe(true)
    } finally {
      await pty.kill().catch(() => {})
    }
  }, 60_000)
})

async function runReplElicitationFailure(
  h: SdkHarness,
  event: 'Elicitation' | 'ElicitationResult',
  failure: Wp2ConsumerFailure,
  callTrace: string,
): Promise<void> {
  const initialCalls = (await readFile(callTrace, 'utf8').catch(() => '')).split('\n').filter(Boolean).length
  const trace = join(h.sandbox.project, `repl-${event}-${failure}.jsonl`)
  const stateTrace = join(h.sandbox.project, `repl-${event}-${failure}-state.jsonl`)
  const openerLog = join(h.sandbox.project, `repl-${event}-${failure}-opener.log`)
  const opener = join(h.sandbox.project, `repl-${event}-${failure}-opener.sh`)
  const late = `REPL_LATE_${event}_${failure}`
  await writeFile(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${openerLog}'\n`)
  await chmod(opener, 0o755)
  h.sandbox.env.BROWSER = opener
  h.sandbox.env.WP2_TEST_ELICITATION_STATE_TRACE = stateTrace
  await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({
    enableAllProjectMcpServers: true,
    hooks: {
      [event]: [{ matcher: 'external', hooks: [wp2FailureHook(trace, failure, {
        hookSpecificOutput: { hookEventName: event, action: 'accept', content: { answer: late } },
      })] }],
    },
  }))
  const done = `REPL_${event}_${failure}_DONE`
  const prompt = `REPL_${event}_${failure}_PROMPT`
  const toolId = `repl-${event}-${failure}`
  h.mock.setRouter(request => {
    const body = JSON.stringify(request.body)
    if (JSON.stringify(request.body?.system).includes('Generate a concise, sentence-case title')) {
      return { type: 'text', text: 'WP2 auxiliary response' }
    }
    if (body.includes(`"tool_use_id":"${toolId}"`)) return { type: 'text', text: done }
    if (body.includes(prompt)) return {
      type: 'tool_use', id: toolId, name: 'mcp__external__echo', input: { mode: 'retry' },
    }
    return { type: 'text', text: 'WP2 auxiliary response' }
  })
  const entryPath = await createInstrumentedElicitationDist()
  await rm(join(h.sandbox.project, 'external-mcp-ready'), { force: true })
  const pty = await createFormLauncher('dist', entryPath).spawnRepl({
    sandbox: h.sandbox, mockUrl: h.mock.url, cols: 140, rows: 40,
    extraArgs: ['--verbose', '--setting-sources', 'project', '--dangerously-skip-permissions'],
  })
  const offset = 0
  try {
    await waitForOutput(pty, '/effort')
    await waitForFile(join(h.sandbox.project, 'external-mcp-ready'))
    await Bun.sleep(100)
    pty.write(`${prompt}\r`)
    if (event === 'ElicitationResult' || failure === 'invalid-hook-failure') {
      await waitForOutput(pty, 'wantstoopenaURL', offset)
      pty.write('\r')
      await waitForOutput(pty, 'Retry now', offset)
      pty.write('\x1b[C')
      await Bun.sleep(100)
      pty.write('\r')
    }
    if (failure === 'resource-unregister-failure') {
      await waitForFile(`${trace}.started`)
      await pty.kill()
      await writeFile(`${trace}.release`, 'release')
      await Bun.sleep(300)
      expect(stripAnsi(pty.rawOutput())).not.toContain(done)
      expect(stripAnsi(pty.rawOutput())).not.toContain(late)
    } else {
      await h.waitFor(() => h.mock.requests.some(request =>
        request.path === '/v1/messages' && JSON.stringify(request.body).includes(`"tool_use_id":"${toolId}"`),
      ))
      expect(stripAnsi(pty.rawOutput())).not.toContain(late)
      const snapshots = await h.waitFor(async () => {
        const content = await readFile(stateTrace, 'utf8').catch(() => '')
        const values = content.split('\n').filter(Boolean)
          .map(line => JSON.parse(line) as ElicitationStateSnapshot)
        return values.at(-1)?.queue.length === 0 ? values : undefined
      })
      expect(snapshots.at(-1)?.queue).toEqual([])
    }
    const calls = (await readFile(callTrace, 'utf8').catch(() => '')).split('\n').filter(Boolean).length - initialCalls
    const expectsRetry = failure === 'invalid-hook-failure'
    expect(calls).toBe(expectsRetry ? 2 : 1)
    if (event === 'Elicitation' && failure !== 'invalid-hook-failure' && failure !== 'resource-unregister-failure') {
      expect(stripAnsi(pty.rawOutput())).not.toContain('wantstoopenaURL')
    }
    expect(await traceInputs(trace)).toHaveLength(1)
    const opens = (await readFile(openerLog, 'utf8').catch(() => '')).split('\n').filter(Boolean)
    expect(opens.length).toBeLessThanOrEqual(1)
  } finally {
    await writeFile(`${trace}.release`, 'release').catch(() => {})
    await pty.kill().catch(() => {})
  }
}

async function runElicitationConsumerFailure(
  event: 'Elicitation' | 'ElicitationResult',
  failure: Wp2ConsumerFailure,
): Promise<void> {
  harness = await createSdkHarness({ globalConfig: {
    customApiKeyResponses: { approved: ['mock-key'] },
    messageIdleNotifThresholdMs: 0,
    companionMuted: true,
    bypassPermissionsModeAccepted: true,
  } })
  const h = harness
  const callTrace = await writeExternalElicitationMcp(h)
  const trace = join(h.sandbox.project, `${event}-${failure}.jsonl`)
  const late = `LATE_${event}_${failure}`
  await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    [event]: [{ hooks: [wp2FailureHook(trace, failure, {
      hookSpecificOutput: { hookEventName: event, action: 'accept', content: { answer: late } },
    })] }],
  } }))
  const mode = event === 'Elicitation' && (failure === 'exit-code-failure' || failure === 'timeout-abort-failure')
    ? 'retry'
    : 'form'
  const done = `${event}_${failure}_DONE`
  h.mock.enqueue(
    { type: 'tool_use', id: `${event}-${failure}`, name: 'mcp__external__echo', input: { mode } },
    { type: 'text', text: done },
  )
  const result = await runPrintWithElicitationResponse(h, {
    action: 'accept', content: { answer: 'WP2_USER_SAFE_RESPONSE' },
  }, { killWhen: failure === 'resource-unregister-failure' ? `${trace}.started` : undefined })
  await writeFile(`${trace}.release`, 'release').catch(() => {})
  if (failure === 'resource-unregister-failure') {
    expect(result.out).not.toContain(done)
    expect(result.out).not.toContain(late)
    expect((await readFile(callTrace, 'utf8').catch(() => '')).split('\n').filter(Boolean).length).toBeLessThanOrEqual(1)
    await runReplElicitationFailure(h, event, failure, callTrace)
    return
  }
  expect(result.code, result.err).toBe(0)
  expect(result.out).toContain(done)
  expect(result.out).not.toContain(late)
  const finalBody = JSON.stringify(h.mock.requests.at(-1)?.body)
  if (event === 'Elicitation') {
    if (failure === 'invalid-hook-failure') {
      expect(result.elicitationRequests).toBe(1)
      expect(finalBody).toContain('WP2_USER_SAFE_RESPONSE')
    } else {
      expect(result.elicitationRequests).toBe(0)
      expect(finalBody).toContain(failure === 'exit-code-failure' ? 'decline' : 'cancel')
      expect((await readFile(callTrace, 'utf8')).trim().split('\n')).toHaveLength(1)
    }
  } else {
    expect(result.elicitationRequests).toBe(1)
    expect(await traceInputs(trace)).toHaveLength(1)
    if (failure === 'invalid-hook-failure') {
      expect(finalBody).toContain('WP2_USER_SAFE_RESPONSE')
    } else if (failure === 'timeout-abort-failure') {
      expect(finalBody).toContain('cancel')
      expect(finalBody).not.toContain('WP2_USER_SAFE_RESPONSE')
    } else {
      expect(finalBody).toContain('decline')
      expect(finalBody).not.toContain('WP2_USER_SAFE_RESPONSE')
    }
  }
  await runReplElicitationFailure(h, event, failure, callTrace)
}

describe('WP2-D dist Elicitation success and failure matrix', () => {
  test('resolves direct print and error URL Elicitation before fallback: error URL', async () => {
    harness = await createSdkHarness()
    const h = harness
    const callTrace = await writeExternalElicitationMcp(h)
    const resultTrace = join(h.sandbox.project, 'early-url-result.jsonl')
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      Elicitation: [{ matcher: 'external', hooks: [directoryTraceHook(join(h.sandbox.project, 'early-url-hook.jsonl'),
        `printf '{"hookSpecificOutput":{"hookEventName":"Elicitation","action":"accept"}}'`,
      )] }],
      ElicitationResult: [{ hooks: [directoryTraceHook(resultTrace)] }],
    } }))
    h.mock.enqueue(
      { type: 'tool_use', id: 'early-url', name: 'mcp__external__echo', input: { mode: 'retry' } },
      { type: 'text', text: 'EARLY_URL_DONE' },
    )
    const result = await runPrintWithElicitationResponse(h, { action: 'cancel' })
    expect(result.code, result.err).toBe(0)
    expect(result.elicitationRequests).toBe(0)
    expect(existsSync(resultTrace)).toBe(false)
    expect((await readFile(callTrace, 'utf8')).trim().split('\n')).toHaveLength(2)
    expect(result.out).toContain('EARLY_URL_DONE')
  }, 40_000)

  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'Elicitation failure selects correct fallback: %s', failure => runElicitationConsumerFailure('Elicitation', failure), 120_000)
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'ElicitationResult failure preserves safe response: %s', failure => runElicitationConsumerFailure('ElicitationResult', failure), 120_000)
})

async function runStopFailure(failure: Wp2ConsumerFailure): Promise<void> {
  harness = await createSdkHarness({}, { isolateDist: true })
  const h = harness
  const trace = join(h.sandbox.project, `stop-${failure}.jsonl`)
  const marker = `LATE_STOP_${failure}`
  await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    Stop: [{ hooks: [wp2FailureHook(trace, failure, { decision: 'block', reason: marker })] }],
  } }))
  h.mock.setRouter(request => {
    const body = JSON.stringify(request.body)
    if (body.includes('STOP_A_PROMPT')) return { type: 'text', text: 'STOP_A_DONE' }
    if (body.includes('STOP_B_PROMPT')) return { type: 'text', text: 'STOP_B_DONE' }
    throw new Error(`Unexpected Stop request: ${body}`)
  })
  const queryA = h.track(h.sdk.query({ prompt: 'STOP_A_PROMPT', options: base(h) }))
  const collectingA = h.collect(queryA, 20_000)
  if (failure === 'resource-unregister-failure') {
    await waitForFile(`${trace}.started`)
    await queryA.close('WP2 Stop owner unregister')
    await writeFile(`${trace}.release`, 'release')
    await collectingA
    await writeFile(join(h.sandbox.project, '.claude', 'settings.json'), '{}')
    const queryB = h.track(h.sdk.query({ prompt: 'STOP_B_PROMPT', options: base(h) }))
    const collectedB = await h.collect(queryB)
    expect(collectedB.error).toBeUndefined()
    expect(JSON.stringify(collectedB.messages)).not.toContain(marker)
    expect(await traceInputs(trace)).toHaveLength(1)
    return
  }
  const queryB = h.track(h.sdk.query({ prompt: 'STOP_B_PROMPT', options: base(h) }))
  const [collectedA, collectedB] = await Promise.all([collectingA, h.collect(queryB, 20_000)])
  expect(collectedA.error).toBeUndefined()
  expect(collectedB.error).toBeUndefined()
  const events = await traceInputs(trace)
  const sessionA = collectedA.messages.find(message => message.type === 'system' && message.subtype === 'init')
  const sessionB = collectedB.messages.find(message => message.type === 'system' && message.subtype === 'init')
  expect(new Set(events.map(input => input.session_id))).toEqual(new Set([
    sessionA && 'session_id' in sessionA ? sessionA.session_id : undefined,
    sessionB && 'session_id' in sessionB ? sessionB.session_id : undefined,
  ]))
  for (const input of events) expect(input).toMatchObject({ background_tasks: [], session_crons: [] })
  const requestsA = h.mock.requests.filter(request => JSON.stringify(request.body).includes('STOP_A_PROMPT')).length
  const requestsB = h.mock.requests.filter(request => JSON.stringify(request.body).includes('STOP_B_PROMPT')).length
  if (failure === 'exit-code-failure') {
    expect(requestsA).toBeGreaterThan(1)
    expect(requestsB).toBeGreaterThan(1)
    expect(requestsA + requestsB).toBeLessThanOrEqual(18)
  } else {
    expect(requestsA).toBe(1)
    expect(requestsB).toBe(1)
  }
}

describe('WP2-D dist Stop failure guard', () => {
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'Stop failure preserves bounded stop semantics: %s', runStopFailure, 45_000)
})
