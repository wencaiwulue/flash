import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Options } from '../../../src/entrypoints/sdk/runtimeTypes.ts'
import { createSdkHarness, createUserInput, pauseAtResult, userMessage, type SdkHarness } from '../support/sdk.ts'
import { createFormLauncher } from '../config-acceptance/form/launcher.ts'
import { stripAnsi } from '../support/ansi.ts'

let harness: SdkHarness | undefined

afterEach(async () => {
  await harness?.cleanup()
  harness = undefined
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
): Promise<void> {
  const deadline = Date.now() + 30_000
  let output = ''
  while (Date.now() < deadline) {
    output = stripAnsi(pty.rawOutput().slice(offset))
    if (output.includes(expected)) return
    await Bun.sleep(10)
  }
  expect(output).toContain(expected)
}

function jsonLines(output: string): Array<Record<string, unknown>> {
  return output.trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('WP2-D dist register_repo_root consumers', () => {
  test('classic SDK returns realpath and the next request sees permissions and all reload consumers', async () => {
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

  test('real REPL releases DirectoryAdded after the first add-dir reply and appends one proactive reply', async () => {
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
      const offset = pty.rawOutput().length
      pty.write(`/add-dir ${directory}\r`)
      await waitForOutput(pty, 'Yes,forthissession', offset)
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
      await waitForOutput(pty, 'Yes,forthissession', clearAddOffset)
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
