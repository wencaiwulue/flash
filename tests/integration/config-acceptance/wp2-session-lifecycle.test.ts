import { afterEach, describe, expect, test } from 'bun:test'
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createMockAnthropic, createResponseGate, type MockAnthropic } from '../support/mock-anthropic.ts'
import { createSandbox, type Sandbox } from '../support/sandbox.ts'
import { stripAnsi } from '../support/ansi.ts'
import { createFormLauncher } from './form/launcher.ts'

let sandbox: Sandbox | undefined
let mock: MockAnthropic | undefined
afterEach(async () => {
  await sandbox?.cleanup()
  await mock?.stop()
  sandbox = undefined
  mock = undefined
})
async function setup(settings: Record<string, unknown>): Promise<void> {
  mock = await createMockAnthropic()
  sandbox = await createSandbox({
    projectSettings: settings,
    globalConfig: {
      customApiKeyResponses: { approved: ['mock-key'] },
      messageIdleNotifThresholdMs: 0,
      companionMuted: true,
    },
  })
  sandbox.env.CLAUDE_CODE_MAX_RETRIES = '0'
  sandbox.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1'
}
function traceCommand(event: string, trace: string): { type: 'command'; command: string } {
  return {
    type: 'command',
    command: `input=$(cat); printf '${event}:%s\n' "$input" >> '${trace}'`,
  }
}
function terminalSequenceCommand(label: string): { type: 'command'; command: string } {
  return {
    type: 'command',
    command: `bun -e 'process.stdout.write(JSON.stringify({terminalSequence:"\\x1b]0;${label}\\x07"}))'`,
  }
}
function expectRawOutputProtocol(result: { out: string; err: string }, format: 'text' | 'json' | 'json-verbose' | 'stream-json'): void {
  expect(result.out).not.toContain('\x1b')
  expect(result.err).not.toContain('[stdout-guard]')
  expect(result.err).not.toContain('hook_response')
  if (format === 'stream-json') lines(result.out)
  else if (format === 'json' || format === 'json-verbose') {
    if (result.out.trim()) JSON.parse(result.out)
  }
}
function lines(out: string): Array<Record<string, unknown>> {
  return out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}
async function transcript(h: Sandbox): Promise<string> {
  let result = ''
  for await (const path of new Bun.Glob('**/*.jsonl').scan({ cwd: h.home, onlyFiles: true, dot: true })) {
    result += await Bun.file(join(h.home, path)).text()
  }
  return result
}
async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!await Bun.file(path).exists() && Date.now() < deadline) await Bun.sleep(10)
  expect(await Bun.file(path).exists()).toBe(true)
}
async function waitForFileContent(path: string, expected: string, timeoutMs: number, offset = 0): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let content = ''
  while (Date.now() < deadline) {
    content = (await readFile(path, 'utf8').catch(() => '')).slice(offset)
    if (content.includes(expected)) return
    await Bun.sleep(10)
  }
  expect(content).toContain(expected)
}
async function waitForOutputSince(
  pty: { rawOutput(): string },
  offset: number,
  expected: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let output = ''
  while (Date.now() < deadline) {
    output = stripAnsi(pty.rawOutput().slice(offset))
    if (output.includes(expected)) return
    await Bun.sleep(10)
  }
  expect(output).toContain(expected)
}

describe('WP2-B real dist acceptance', () => {
  test('init-only has no conversation result and init/maintenance Setup context reaches a real request', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const trace = join(h.project, 'setup-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      Setup: [{ hooks: [traceCommand('Setup', trace), {
        type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"Setup","additionalContext":"SETUP_CONTEXT"}}'`,
      }, {
        type: 'command', command: `printf 'SETUP_STDERR' >&2; exit 1`,
      }] }],
      SessionStart: [{ hooks: [traceCommand('SessionStart', trace)] }],
      SessionEnd: [{ hooks: [traceCommand('SessionEnd', trace)] }],
    } }))
    const initOnly = await createFormLauncher('dist').runPrint([
      '--init-only', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(initOnly.code).toBe(0)
    expect(lines(initOnly.out).some(message => message.type === 'result')).toBe(false)
    const setupResponses = lines(initOnly.out).filter(message => message.subtype === 'hook_response' && message.hook_event === 'Setup')
    expect(setupResponses.some(message => JSON.stringify(message).includes('SETUP_CONTEXT') && message.exit_code === 0)).toBe(true)
    expect(setupResponses.some(message => JSON.stringify(message).includes('SETUP_STDERR') && message.exit_code === 1)).toBe(true)
    const initTrace = (await readFile(trace, 'utf8')).trim().split('\n').map(line => line.split(':', 1)[0])
    expect(initTrace).toEqual(['Setup', 'SessionStart', 'SessionEnd'])
    await rm(trace)
    m.enqueue({ type: 'text', text: 'INIT_DONE' })
    const init = await createFormLauncher('dist').runPrint([
      '-p', '--init', 'INIT_PROMPT', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(init.code).toBe(0)
    expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('SETUP_CONTEXT')
    m.enqueue({ type: 'text', text: 'MAINTENANCE_DONE' })
    const maintenance = await createFormLauncher('dist').runPrint([
      '-p', '--maintenance', 'MAINTENANCE_PROMPT', '--output-format', 'json',
    ], h, m.url)
    expect(maintenance.code).toBe(0)
    expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('SETUP_CONTEXT')
    const events = (await readFile(trace, 'utf8')).split('\n').filter(Boolean)
    expect(events.at(-1)).toContain('"reason":"other"')
    expect(events.some(event => event.includes('"trigger":"maintenance"'))).toBe(true)
    await rm(trace)
    m.enqueue({ type: 'text', text: 'ORDINARY_DONE' })
    const ordinary = await createFormLauncher('dist').runPrint(['-p', 'ORDINARY'], h, m.url)
    expect(ordinary.code).toBe(0)
    const ordinaryTrace = (await readFile(trace, 'utf8')).split('\n').filter(Boolean)
    expect(ordinaryTrace.some(event => event.startsWith('Setup:'))).toBe(false)
  }, 45_000)

  test.each(['text', 'json', 'json-verbose', 'stream-json'] as const)('raw %s stdout excludes SessionStart terminal sequences', async format => {
    await setup({
      preferredNotifChannel: 'notifications_disabled',
      hooks: {
        SessionStart: [{ hooks: [terminalSequenceCommand('RAW_SESSION_START')] }],
      },
    })
    const h = sandbox!
    const m = mock!
    m.enqueue({ type: 'text', text: 'RAW_PROTOCOL_OK' })
    const args = ['-p', 'RAW_PROTOCOL', '--output-format', format === 'json-verbose' ? 'json' : format]
    if (format === 'json-verbose' || format === 'stream-json') args.push('--verbose')
    if (format === 'stream-json') args.push('--include-hook-events')
    const result = await createFormLauncher('dist').runPrint(args, h, m.url)
    expect(result.code).toBe(0)
    expectRawOutputProtocol(result, format)
    expect(result.err).toContain('\x1b]0;RAW_SESSION_START\x07')
    if (format === 'text') expect(result.out).toBe('RAW_PROTOCOL_OK\n')
  }, 45_000)

  test.each(['text', 'json', 'json-verbose', 'stream-json'] as const)('raw %s init-only stdout excludes Setup and SessionStart terminal sequences', async format => {
    await setup({ hooks: {
      Setup: [{ hooks: [terminalSequenceCommand('RAW_SETUP')] }],
      SessionStart: [{ hooks: [terminalSequenceCommand('RAW_INIT_SESSION_START')] }],
    } })
    const args = ['--init-only', '--output-format', format === 'json-verbose' ? 'json' : format]
    if (format === 'json-verbose' || format === 'stream-json') args.push('--verbose')
    if (format === 'stream-json') args.push('--include-hook-events')
    const result = await createFormLauncher('dist').runPrint(args, sandbox!, mock!.url)
    expect(result.code).toBe(0)
    expectRawOutputProtocol(result, format)
    expect(result.err).toContain('\x1b]0;RAW_SETUP\x07')
    expect(result.err).toContain('\x1b]0;RAW_INIT_SESSION_START\x07')
  }, 45_000)

  test.each(['text', 'json', 'json-verbose', 'stream-json'] as const)('%s assistant/result replacement and transcript/next request original', async format => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const stopMarker = join(h.project, 'display-stop-once')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      MessageDisplay: [{ hooks: [{
        type: 'command',
        command: `bun -e 'const i=JSON.parse(await new Response(Bun.stdin).text());console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"MessageDisplay",displayContent:"DISPLAY_REPLACED"}}))'`,
      }] }],
      Stop: [{ hooks: [{
        type: 'command',
        command: `if [ ! -f '${stopMarker}' ]; then printf blocked > '${stopMarker}'; printf '{"decision":"block","reason":"NEXT_TURN"}'; fi`,
      }] }],
    } }))
    m.enqueue(
      { type: 'text', text: 'ORIGINAL_DISPLAY' },
      { type: 'text', text: 'ORIGINAL_NEXT' },
    )
    const args = ['-p', 'DISPLAY', '--output-format', format === 'json-verbose' ? 'json' : format]
    if (format === 'json-verbose' || format === 'stream-json') args.push('--verbose')
    const result = await createFormLauncher('dist').runPrint(args, h, m.url)
    expect(result.code).toBe(0)
    if (format === 'text') expect(result.out).toBe('DISPLAY_REPLACED\n')
    else {
      const output = lines(result.out).flatMap(message =>
        Array.isArray(message) ? message as Array<Record<string, unknown>> : [message]
      )
      const serialized = JSON.stringify(output)
      expect(serialized).toContain('DISPLAY_REPLACED')
      expect(serialized).not.toContain('ORIGINAL_DISPLAY')
      if (format !== 'json') expect(output.some(message => message.type === 'assistant')).toBe(true)
      expect(output.findLast(message => message.type === 'result')).toMatchObject({ result: 'DISPLAY_REPLACED' })
    }
    const requests = m.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1]!.body)).toContain('ORIGINAL_DISPLAY')
    expect(JSON.stringify(requests[1]!.body)).not.toContain('DISPLAY_REPLACED')
    expect(await transcript(h)).toContain('ORIGINAL_DISPLAY')
    expect(await transcript(h)).not.toContain('DISPLAY_REPLACED')
  }, 45_000)

  test('print initial-only starts one turn and synchronous initial precedes explicit', async () => {
    await setup({ hooks: { SessionStart: [{ hooks: [{
      type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","initialUserMessage":"PRINT_SYNC_INITIAL"}}'`,
    }] }] } })
    const h = sandbox!
    const m = mock!
    m.enqueue({ type: 'text', text: 'INITIAL_ONLY_RESPONSE' })
    const initialOnly = await createFormLauncher('dist').runPrint(['-p', '--output-format', 'json'], h, m.url)
    expect(initialOnly.code).toBe(0)
    let requests = m.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0]!.body)).toContain('PRINT_SYNC_INITIAL')
    m.enqueue(
      { type: 'text', text: 'SYNC_INITIAL_RESPONSE' },
      { type: 'text', text: 'SYNC_EXPLICIT_RESPONSE' },
    )
    const explicit = await createFormLauncher('dist').runPrint(['-p', 'PRINT_SYNC_EXPLICIT', '--output-format', 'json'], h, m.url)
    expect(explicit.code).toBe(0)
    requests = m.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(3)
    const lastUsers = requests.slice(1).map(request => {
      const messages = request.body?.messages as Array<{ content: unknown }>
      return JSON.stringify(messages.at(-1)?.content)
    })
    expect(lastUsers[0]).toContain('PRINT_SYNC_INITIAL')
    expect(lastUsers[1]).toContain('PRINT_SYNC_EXPLICIT')
  }, 45_000)

  test('print waits for asynchronous initial-only SessionStart input without duplicating the turn', async () => {
    await setup({ hooks: { SessionStart: [{ hooks: [{
      type: 'command',
      command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":2000}\n'; sleep 0.1; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","initialUserMessage":"PRINT_ASYNC_ONLY"}}\n'`,
    }] }] } })
    const h = sandbox!
    const m = mock!
    m.enqueue({ type: 'text', text: 'ASYNC_ONLY_RESPONSE' })
    const result = await createFormLauncher('dist').runPrint([
      '-p', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(result.code).toBe(0)
    expect(result.err).not.toContain('Input must be provided')
    const requests = m.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(1)
    const users = (requests[0]!.body?.messages as Array<{ content: unknown }>)
      .map(message => JSON.stringify(message.content))
    expect(users.filter(content => content.includes('PRINT_ASYNC_ONLY'))).toHaveLength(1)
    expect(lines(result.out).filter(message => message.type === 'result')).toHaveLength(1)
  }, 45_000)

  test('print without explicit or synchronous/late initial preserves the async timeout error', async () => {
    await setup({ hooks: { SessionStart: [{ hooks: [{
      type: 'command',
      command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":150}\n'; sleep 5`,
    }] }] } })
    const result = await createFormLauncher('dist').runPrint([
      '-p', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], sandbox!, mock!.url)
    expect(result.code).toBe(1)
    expect(result.err).toContain('Input must be provided')
    expect(lines(result.out).some(message =>
      message.subtype === 'hook_response' && message.hook_event === 'SessionStart'
    )).toBe(true)
    expect(mock!.requests.filter(request => request.path === '/v1/messages')).toHaveLength(0)
  }, 45_000)

  test('print reloads a dynamically created SessionStart skill before stream-json init', async () => {
    await setup({ hooks: { SessionStart: [{ hooks: [{
      type: 'command',
      command: `dir=.claude/skills/reloaded-print; mkdir -p "$dir"; printf '%s\n' '---' 'name: reloaded-print' 'description: Reload print evidence' '---' 'PRINT_RELOAD_BODY $ARGUMENTS' > "$dir/SKILL.md"; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","reloadSkills":true}}'`,
    }] }] } })
    const h = sandbox!
    const m = mock!
    m.enqueue({ type: 'text', text: 'PRINT_RELOAD_DONE' })
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'PRINT_RELOAD', '--output-format', 'stream-json', '--verbose',
    ], h, m.url)
    expect(result.code).toBe(0)
    const init = lines(result.out).find(message => message.subtype === 'init')
    expect(init?.slash_commands).toEqual(expect.arrayContaining(['reloaded-print']))
  }, 45_000)

  test('PTY awaitPendingHooks shares its reload with an immediate dynamic skill submission', async () => {
    await setup({ hooks: { SessionStart: [{ hooks: [{
      type: 'command',
      command: `dir=.claude/skills/reloaded-interactive; mkdir -p "$dir"; printf '%s\n' '---' 'name: reloaded-interactive' 'description: Reload interactive evidence' '---' 'RELOAD_INTERACTIVE_BODY $ARGUMENTS' > "$dir/SKILL.md"; sleep 1; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","reloadSkills":true}}'`,
    }] }] } })
    const h = sandbox!
    const m = mock!
    m.setRouter(request => {
      const model = request.body?.model
      if (typeof model === 'string' && model.includes('haiku')) return { type: 'text', text: 'HAIKU_AUX_OK' }
      return { type: 'text', text: 'RELOAD_INTERACTIVE_OK' }
    })
    const debugFile = join(h.project, 'reload-debug.log')
    const pty = await createFormLauncher('dist').spawnRepl({
      sandbox: h,
      mockUrl: m.url,
      extraArgs: ['--debug-file', debugFile],
    })
    try {
      await pty.waitFor('/effort', 30_000)
      const isMainRequest = (request: MockAnthropic['requests'][number]) =>
        request.path === '/v1/messages' &&
        !(typeof request.body?.model === 'string' && request.body.model.includes('haiku'))
      const previousMainRequests = m.requests.filter(isMainRequest).length
      const debugOffset = (await readFile(debugFile, 'utf8')).length
      pty.write('/reloaded-interactive PTY_ARGUMENT\r')
      await waitForFileContent(debugFile, 'REPL message_stop consumed:', 10_000, debugOffset)
      const nextRequest = m.requests.filter(isMainRequest)[previousMainRequests]
      expect(JSON.stringify(nextRequest?.body)).toContain('RELOAD_INTERACTIVE_BODY PTY_ARGUMENT')
      const redrawOffset = pty.rawOutput().length
      pty.write('\x0c')
      await waitForOutputSince(pty, redrawOffset, 'RELOAD_INTERACTIVE_OK', 10_000)
      expect(pty.rawOutput()).not.toContain('Unknown skill:')
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('print resume/fork sends source and all four transcript-derived cache fields', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    m.enqueue(
      { type: 'text', text: 'PRINT_SEED' },
      { type: 'text', text: 'PRINT_RESUME_DONE' },
      { type: 'text', text: 'PRINT_FORK_DONE' },
    )
    const seed = await createFormLauncher('dist').runPrint(['-p', 'PRINT_SEED', '--output-format', 'json'], h, m.url)
    expect(seed.code).toBe(0)
    const sessionId = lines(seed.out)[0]!.session_id as string
    const trace = join(h.project, 'resume-cache-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      SessionStart: [{ hooks: [traceCommand('SessionStart', trace)] }],
    } }))
    const resumed = await createFormLauncher('dist').runPrint([
      '-p', 'PRINT_RESUME', '--resume', sessionId, '--output-format', 'json',
    ], h, m.url)
    expect(resumed.code).toBe(0)
    const forked = await createFormLauncher('dist').runPrint([
      '-p', 'PRINT_FORK', '--resume', sessionId, '--fork-session', '--output-format', 'json',
    ], h, m.url)
    expect(forked.code).toBe(0)
    const inputs = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line.slice(line.indexOf(':') + 1)) as Record<string, unknown>)
    expect(inputs.map(input => input.source)).toEqual(['resume', 'fork'])
    for (const input of inputs) {
      expect(input.seconds_since_last_response).toEqual(expect.any(Number))
      expect(input.context_tokens).toEqual(expect.any(Number))
      expect(input.prompt_cache_likely_expired).toEqual(expect.any(Boolean))
      expect(input.estimated_cache_write_usd).toEqual(expect.any(Number))
      expect(input).not.toHaveProperty('session_title')
    }
  }, 45_000)

  test('PTY resume chooser fork sends fork source, title, model and all cache fields', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    m.enqueue({ type: 'text', text: 'CHOOSER_SEED_RESPONSE' })
    const seed = await createFormLauncher('dist').runPrint([
      '-p', 'CHOOSER_SEED', '--output-format', 'json',
    ], h, m.url)
    expect(seed.code).toBe(0)
    const sessionId = lines(seed.out)[0]!.session_id as string
    const sessionPaths: string[] = []
    for await (const path of new Bun.Glob(`**/${sessionId}.jsonl`).scan({
      cwd: h.home, onlyFiles: true, dot: true,
    })) sessionPaths.push(path)
    expect(sessionPaths).toHaveLength(1)
    await appendFile(join(h.home, sessionPaths[0]!), `${JSON.stringify({
      type: 'custom-title', sessionId, customTitle: 'CHOOSER_FORK_TITLE',
    })}\n`)

    const trace = join(h.project, 'interactive-resume-cache-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({
      preferredNotifChannel: 'notifications_disabled',
      hooks: { SessionStart: [{ hooks: [traceCommand('SessionStart', trace)] }] },
    }))
    const pty = await createFormLauncher('dist').spawnRepl({
      sandbox: h,
      mockUrl: m.url,
      cols: 140,
      rows: 40,
      extraArgs: ['--resume', '--fork-session'],
    })
    try {
      await pty.waitFor('CHOOSER_FORK_TITLE', 30_000)
      pty.write('\r')
      await pty.waitFor('/effort', 30_000)

      let inputs: Array<Record<string, unknown>> = []
      const deadline = Date.now() + 15_000
      while (inputs.length < 1 && Date.now() < deadline) {
        inputs = (await readFile(trace, 'utf8').catch(() => '')).trim().split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line.slice(line.indexOf(':') + 1)) as Record<string, unknown>)
        if (inputs.length < 1) await Bun.sleep(20)
      }
      expect(inputs).toHaveLength(1)
      const input = inputs[0]!
      expect(input.source).toBe('fork')
      expect(input.session_title).toBe('CHOOSER_FORK_TITLE')
      expect(input.model).toEqual(expect.any(String))
      expect(input.model).not.toBe('')
      expect(input.seconds_since_last_response).toEqual(expect.any(Number))
      expect(input.context_tokens).toEqual(expect.any(Number))
      expect(input.prompt_cache_likely_expired).toEqual(expect.any(Boolean))
      expect(input.estimated_cache_write_usd).toEqual(expect.any(Number))
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('PTY REPL branch sends fork source, title, model and all cache fields', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const trace = join(h.project, 'repl-branch-cache-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({
      preferredNotifChannel: 'notifications_disabled',
      hooks: {
        SessionStart: [{ hooks: [traceCommand('SessionStart', trace)] }],
      },
    }))
    m.setRouter(request => {
      const model = request.body?.model
      if (typeof model === 'string' && model.includes('haiku')) return { type: 'text', text: 'HAIKU_AUX_OK' }
      return { type: 'text', text: 'REPL_BRANCH_SEED_RESPONSE' }
    })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('REPL_BRANCH_SEED\r')
      let seededTranscript = ''
      const transcriptDeadline = Date.now() + 30_000
      while (Date.now() < transcriptDeadline) {
        seededTranscript = await transcript(h)
        if (seededTranscript.includes('"type":"assistant"') && seededTranscript.includes('"usage"')) break
        await Bun.sleep(20)
      }
      expect(seededTranscript).toContain('"type":"assistant"')
      expect(seededTranscript).toContain('"usage"')
      pty.write('/branch REPL_BRANCH_TITLE\r')

      let inputs: Array<Record<string, unknown>> = []
      const deadline = Date.now() + 15_000
      while (inputs.length < 2 && Date.now() < deadline) {
        inputs = (await readFile(trace, 'utf8').catch(() => '')).trim().split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line.slice(line.indexOf(':') + 1)) as Record<string, unknown>)
        if (inputs.length < 2) await Bun.sleep(20)
      }
      expect(inputs).toHaveLength(2)
      const input = inputs[1]!
      expect(input.source).toBe('fork')
      expect(input.session_title).toBe('REPL_BRANCH_TITLE (Branch)')
      expect(input.model).toEqual(expect.any(String))
      expect(input.model).not.toBe('')
      expect(input.seconds_since_last_response).toEqual(expect.any(Number))
      expect(input.context_tokens).toEqual(expect.any(Number))
      expect(input.prompt_cache_likely_expired).toEqual(expect.any(Boolean))
      expect(input.estimated_cache_write_usd).toEqual(expect.any(Number))
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('print SessionEnd marker follows result and late initial is a separate request', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const trace = join(h.project, 'lifecycle-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      SessionStart: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":10000}\n'; printf started >> '${trace}'; while [ ! -f late-release ]; do sleep 0.02; done; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","initialUserMessage":"PRINT_LATE_INITIAL"}}\n'`,
      }] }],
      SessionEnd: [{ hooks: [traceCommand('SessionEnd', trace)] }],
    } }))
    const firstResponse = createResponseGate()
    m.enqueue(
      { type: 'text', text: 'EXPLICIT_RESPONSE', gate: firstResponse },
      { type: 'text', text: 'LATE_RESPONSE' },
    )
    const running = createFormLauncher('dist').runPrint([
      '-p', 'PRINT_EXPLICIT', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    const deadline = Date.now() + 5_000
    while (m.requests.filter(request => request.path === '/v1/messages').length < 1 && Date.now() < deadline) await Bun.sleep(10)
    firstResponse.release()
    await Bun.sleep(100)
    await writeFile(join(h.project, 'late-release'), 'release')
    while (m.requests.filter(request => request.path === '/v1/messages').length < 2 && Date.now() < deadline) await Bun.sleep(10)
    const result = await running
    expect(result.code).toBe(0)
    const requests = m.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    const lastUsers = requests.map(request => {
      const messages = request.body?.messages as Array<{ content: unknown }>
      return JSON.stringify(messages.at(-1)?.content)
    })
    expect(lastUsers[0]).toContain('PRINT_EXPLICIT')
    expect(lastUsers[1]).toContain('PRINT_LATE_INITIAL')
    expect(lastUsers.filter(content => content.includes('PRINT_EXPLICIT'))).toHaveLength(1)
    const messages = lines(result.out)
    const resultIndex = messages.findIndex(message => message.type === 'result')
    const endIndex = messages.findIndex(message => message.subtype === 'hook_response' && message.hook_event === 'SessionEnd')
    expect(endIndex).toBeGreaterThan(resultIndex)
  }, 45_000)

  test('manual compact success order/instructions/summary and blocked no-summary path', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const trace = join(h.project, 'compact-trace')
    const seedIdle = join(h.project, 'compact-seed-idle')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({
      preferredNotifChannel: 'notifications_disabled',
      hooks: {
      Notification: [{ hooks: [{ type: 'command', command: `printf idle >> '${seedIdle}'` }] }],
      PreCompact: [{ hooks: [
        { type: 'command', command: `printf PRE_INSTRUCTIONS` },
        traceCommand('PreCompact', trace),
      ] }],
      SessionStart: [{ matcher: 'compact', hooks: [traceCommand('SessionStartCompact', trace)] }],
      PostCompact: [{ hooks: [traceCommand('PostCompact', trace)] }],
    } }))
    m.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (body.includes('PRE_INSTRUCTIONS')) return { type: 'text', text: 'ORIGINAL_COMPACT_SUMMARY' }
      return { type: 'text', text: 'SEED_RESPONSE' }
    })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('seed conversation\r')
      await waitForFile(seedIdle, 30_000)
      const seedRedrawOffset = pty.rawOutput().length
      pty.write('\x0c')
      await waitForOutputSince(pty, seedRedrawOffset, 'SEED_RESPONSE', 30_000)
      pty.write('/compact\r')
      await pty.waitFor('Compacted', 30_000)
      const events = (await readFile(trace, 'utf8')).trim().split('\n')
      expect(events.map(event => event.split(':', 1)[0])).toEqual(['PreCompact', 'SessionStartCompact', 'PostCompact'])
      expect(events[2]).toContain('ORIGINAL_COMPACT_SUMMARY')
      expect(m.requests.some(request => JSON.stringify(request.body).includes('PRE_INSTRUCTIONS'))).toBe(true)
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('manual PreCompact block shows the reason and never requests a summary', async () => {
    await setup({})
    const h = sandbox!
    const trace = join(h.project, 'blocked-compact-trace')
    const seedIdle = join(h.project, 'blocked-compact-seed-idle')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({
      preferredNotifChannel: 'notifications_disabled',
      hooks: {
      Notification: [{ hooks: [{ type: 'command', command: `printf idle >> '${seedIdle}'` }] }],
      PreCompact: [{ hooks: [{
        type: 'command', command: `printf 'MANUAL_BLOCKED' >&2; exit 2`,
      }] }],
      SessionStart: [{ matcher: 'compact', hooks: [traceCommand('SessionStartCompact', trace)] }],
      PostCompact: [{ hooks: [traceCommand('PostCompact', trace)] }],
    } }))
    const m = mock!
    m.enqueue({ type: 'text', text: 'SEED_RESPONSE' })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('seed conversation\r')
      await waitForFile(seedIdle, 30_000)
      const seedRedrawOffset = pty.rawOutput().length
      pty.write('\x0c')
      await waitForOutputSince(pty, seedRedrawOffset, 'SEED_RESPONSE', 30_000)
      pty.write('/compact\r')
      await pty.waitFor('MANUAL_BLOCKED', 30_000)
      expect(stripAnsi(pty.output()).replace(/\s/g, '')).toContain('CompactionblockedbyPreCompacthook')
      expect(pty.output()).toContain('MANUAL_BLOCKED')
      expect(m.requests.filter(request => request.path === '/v1/messages')).toHaveLength(1)
      expect(await Bun.file(trace).exists()).toBe(false)
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('PTY interactive batches/final and notifications_disabled terminal writer are observable', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const displayTrace = join(h.project, 'display-trace')
    const notificationTrace = join(h.project, 'notification-trace')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({
      preferredNotifChannel: 'notifications_disabled',
      hooks: {
        MessageDisplay: [{ hooks: [{
          type: 'command',
          command: `input=$(cat); printf '%s\n' "$input" >> '${displayTrace}'; WP2_INPUT="$input" bun -e 'const i=JSON.parse(process.env.WP2_INPUT);console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"MessageDisplay",displayContent:i.delta.toUpperCase()}}))'`,
        }] }],
        Notification: [{ hooks: [{
          type: 'command',
          command: `printf idle >> '${notificationTrace}'; bun -e 'process.stdout.write(JSON.stringify({terminalSequence:"\\x1b]0;WP2_WRITER\\x07"}))'`,
        }] }],
      },
    }))
    m.enqueue({ type: 'text', text: 'line one\nline two\n', textChunks: ['line one\n', 'line two\n'] })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('display batches\r')
      await pty.waitFor('WP2_WRITER', 30_000)
      expect(stripAnsi(pty.output()).replace(/\s/g, '')).toContain('LINETWO')
      const display = (await readFile(displayTrace, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      expect(display.at(-1)).toMatchObject({ final: true, delta: '' })
      expect(display.filter(event => event.final)).toHaveLength(1)
      expect(display.map(event => event.index)).toEqual(display.map((_, index) => index))
      expect(pty.rawOutput()).toContain('\x1b]0;WP2_WRITER\x07')
      expect(await readFile(notificationTrace, 'utf8')).toBe('idle')
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('PTY cancel abandons a gated MessageDisplay before late release', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const displayTrace = join(h.project, 'cancel-display-trace')
    const started = join(h.project, 'cancel-display-started')
    const release = join(h.project, 'cancel-display-release')
    const finished = join(h.project, 'cancel-display-finished')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      MessageDisplay: [{ hooks: [{
        type: 'command',
        command: `input=$(cat); printf '%s\n' "$input" >> '${displayTrace}'; printf started >> '${started}'; while [ ! -f '${release}' ]; do sleep 0.02; done; WP2_INPUT="$input" bun -e 'const i=JSON.parse(process.env.WP2_INPUT);console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"MessageDisplay",displayContent:"LATE_AFTER_CANCEL"}}))'; printf 'finished\n' >> '${finished}'`,
      }] }],
    } }))
    m.enqueue({ type: 'text', text: 'ORIGINAL_BEFORE_CANCEL\n', textChunks: ['ORIGINAL_BEFORE_CANCEL\n'] })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('cancel display\r')
      const startDeadline = Date.now() + 5_000
      while (!await Bun.file(started).exists() && Date.now() < startDeadline) await Bun.sleep(10)
      expect(await Bun.file(started).exists()).toBe(true)
      pty.write('\x1b')
      await pty.waitFor('ORIGINAL_BEFORE_CANCEL', 5_000)
      await writeFile(release, 'release')
      const finishDeadline = Date.now() + 5_000
      while (!await Bun.file(finished).exists() && Date.now() < finishDeadline) await Bun.sleep(10)
      expect(await Bun.file(finished).exists()).toBe(true)
      await Bun.sleep(200)
      expect(pty.rawOutput()).not.toContain('LATE_AFTER_CANCEL')
      const display = (await readFile(displayTrace, 'utf8')).trim().split('\n')
        .map(line => JSON.parse(line) as { final: boolean; delta: string })
      expect(display).toHaveLength(1)
      expect(display[0]).toMatchObject({ final: false, delta: 'ORIGINAL_BEFORE_CANCEL\n' })
      expect(display.some(event => event.final)).toBe(false)
      pty.write('/exit\r')
      await pty.exited()
    } finally {
      await writeFile(release, 'release').catch(() => {})
      await pty.kill().catch(() => {})
    }
  }, 60_000)
})
