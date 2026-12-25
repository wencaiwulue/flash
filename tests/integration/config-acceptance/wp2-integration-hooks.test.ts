import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createMockAnthropic, createResponseGate, MOCK_API_KEY, type MockAnthropic } from '../support/mock-anthropic.ts'
import { distMainPath } from '../support/dist-fixture.ts'
import { stripAnsi } from '../support/ansi.ts'
import { createSandbox, type Sandbox } from '../support/sandbox.ts'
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
    globalConfig: { customApiKeyResponses: { approved: ['mock-key'] } },
  })
  sandbox.env.CLAUDE_CODE_MAX_RETRIES = '0'
}

function quote(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`
}

async function activeSessions(h: Sandbox): Promise<unknown[]> {
  const config = JSON.parse(await readFile(join(h.home, '.claude.json'), 'utf8')) as {
    projects?: Record<string, { activeWorktreeSession?: unknown }>
  }
  return Object.values(config.projects ?? {})
    .map(project => project.activeWorktreeSession)
    .filter(value => value !== undefined)
}

describe('WP2-D real dist worktree hooks', () => {
  test('keeps failed WorktreeRemove recoverable and retries once', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const worktree = join(h.home, 'hook-worktree')
    const trace = join(h.home, 'remove-trace')
    const failOnce = join(h.home, 'remove-failed-once')
    await import('node:fs/promises').then(({ writeFile }) => writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      WorktreeCreate: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; mkdir -p ${quote(worktree)}; printf 'WORKTREE_BANNER\\n'; printf '\\033[32m%s\\033[0m\\n\\n' ${quote(worktree)}`,
      }] }],
      WorktreeRemove: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; printf 'attempt\\n' >> ${quote(trace)}; if [ ! -f ${quote(failOnce)} ]; then printf failed > ${quote(failOnce)}; printf 'DIST_REMOVE_RETRY' >&2; exit 1; fi; rm -rf ${quote(worktree)}`,
      }] }],
    } })))
    m.enqueue(
      { type: 'tool_use', id: 'enter-worktree', name: 'EnterWorktree', input: { name: 'dist-retry' } },
      { type: 'tool_use', id: 'remove-failed', name: 'ExitWorktree', input: { action: 'remove', discard_changes: true } },
      { type: 'tool_use', id: 'observe-cwd', name: 'Bash', input: { command: 'pwd', description: 'Observe retry cwd' } },
      { type: 'tool_use', id: 'remove-retry', name: 'ExitWorktree', input: { action: 'remove', discard_changes: true } },
      { type: 'text', text: 'DIST_WORKTREE_RETRY_DONE' },
    )
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'enter, fail removal once, observe cwd, retry removal',
      '--allowedTools', 'EnterWorktree,ExitWorktree,Bash',
      '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(result.code).toBe(0)
    expect(result.out).toContain('DIST_WORKTREE_RETRY_DONE')
    expect(await readFile(trace, 'utf8')).toBe('attempt\nattempt\n')
    expect(existsSync(worktree)).toBe(false)
    expect(await activeSessions(h)).toEqual([])
    const finalRequest = JSON.stringify(m.requests.at(-1)?.body)
    expect(finalRequest).toContain('WorktreeRemove hook failed')
    expect(finalRequest).toContain(await realpath(h.project))
    expect(finalRequest).toContain('Exited and removed worktree')
    expect(finalRequest).not.toContain('exiting anyway')
  }, 30_000)

  test('WorktreeCreate failure preserves session: exit-code-failure', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    execFileSync('git', ['init', '-q', h.project])
    const worktree = join(h.home, 'created-by-good-hook')
    await import('node:fs/promises').then(({ writeFile }) => writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      WorktreeCreate: [{ hooks: [
        {
          type: 'command',
          command: `cat >/dev/null; mkdir -p ${quote(worktree)}; printf '%s\\n' ${quote(worktree)}`,
        },
        { type: 'command', command: "cat >/dev/null; printf 'DIST_CREATE_FAILURE' >&2; exit 1" },
      ] }],
    } })))
    m.enqueue(
      { type: 'tool_use', id: 'enter-failed', name: 'EnterWorktree', input: { name: 'dist-create-failure' } },
      { type: 'text', text: 'DIST_WORKTREE_CREATE_FAILURE_DONE' },
    )
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'attempt a worktree whose second Create hook fails',
      '--allowedTools', 'EnterWorktree',
      '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(result.code).toBe(0)
    expect(result.out).toContain('DIST_WORKTREE_CREATE_FAILURE_DONE')
    expect(JSON.stringify(m.requests.at(-1)?.body)).toMatch(/WorktreeCreate hook (failed|returned)/)
    expect(existsSync(worktree)).toBe(true)
    expect(existsSync(join(h.project, '.claude', 'worktrees'))).toBe(false)
    expect(await activeSessions(h)).toEqual([])
  }, 30_000)
})

type ConsumerFailure = 'invalid-hook-failure' | 'exit-code-failure' | 'timeout-abort-failure' | 'resource-unregister-failure'

async function waitForConsumer(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await Bun.sleep(20)
  }
  throw new Error('Timed out waiting for WP2 consumer side effect')
}

async function hookInputs(trace: string): Promise<Array<Record<string, unknown>>> {
  const content = await readFile(trace, 'utf8').catch(() => '')
  return content.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

function tracingCommand(trace: string, output = '', extra = ''): string {
  return `input=$(cat); printf '%s\\n' "$input" >> ${quote(trace)}; ${extra ? `${extra}; ` : ''}${output ? `printf '%s' ${quote(output)}` : ':'}`
}

function consumerHook(trace: string, failure: ConsumerFailure | 'success', output: Record<string, unknown> = {}) {
  const encoded = JSON.stringify(output)
  if (failure === 'invalid-hook-failure') {
    return { type: 'command' as const, command: tracingCommand(trace, '', `printf 'not-json'`) }
  }
  if (failure === 'exit-code-failure') {
    return { type: 'command' as const, command: tracingCommand(trace, '', `printf 'WP2_EXIT_BLOCK' >&2; exit 2`) }
  }
  if (failure === 'timeout-abort-failure') {
    return { type: 'command' as const, timeout: 0.05, command: tracingCommand(trace, '', `sleep 0.3; printf '%s' ${quote(encoded)}`) }
  }
  if (failure === 'resource-unregister-failure') {
    const started = `${trace}.started`
    const release = `${trace}.release`
    return { type: 'command' as const, command: tracingCommand(trace, '', `: > ${quote(started)}; while [ ! -f ${quote(release)} ]; do sleep 0.02; done; printf '%s' ${quote(encoded)}`) }
  }
  return { type: 'command' as const, command: tracingCommand(trace, encoded) }
}

async function replaceProjectSettings(h: Sandbox, settings: Record<string, unknown>): Promise<void> {
  await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify(settings))
}

function promptContextHook(marker: string) {
  return [{ hooks: [{ type: 'command', command: `cat >/dev/null; printf '%s' ${quote(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: marker },
  }))}` }] }]
}

describe('WP2-D real dist workspace consumers', () => {
  test('reloads latest settings and applies ConfigChange stdout', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    h.env.CLAUDE_CODE_DEBUG_LOGS_DIR = join(h.home, 'config-debug.log')
    const trace = join(h.home, 'config-success.jsonl')
    const configHook = consumerHook(trace, 'success', { continue: true, systemMessage: 'WP2_CONFIG_STDOUT' })
    await replaceProjectSettings(h, { hooks: {
      ConfigChange: [{ matcher: 'project_settings', hooks: [configHook] }],
    } })
    m.setRouter(() => ({ type: 'text', text: 'CONFIG_RELOAD_SUCCESS_DONE' }))
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40, extraArgs: ['--debug'] })
    try {
      await pty.waitFor('/effort', 30_000)
      await waitForConsumer(async () => (await readFile(h.env.CLAUDE_CODE_DEBUG_LOGS_DIR!, 'utf8').catch(() => '')).includes('Watching for changes in setting files'))
      await Bun.sleep(500)
      await replaceProjectSettings(h, { hooks: {
        ConfigChange: [{ matcher: 'project_settings', hooks: [configHook] }],
        UserPromptSubmit: promptContextHook('WP2_CONFIG_RELOADED'),
      } })
      await waitForConsumer(async () => (await hookInputs(trace)).length === 1).catch(async error => {
        throw new Error(`${String(error)}\n${stripAnsi(pty.rawOutput())}\ntrace=${await readFile(trace, 'utf8').catch(() => '')}\ndebug=${(await readFile(h.env.CLAUDE_CODE_DEBUG_LOGS_DIR!, 'utf8').catch(() => '')).split('\n').filter(line => /ConfigChange|InstructionsLoaded|Detected change|Hook |hook blocked|syntax|Watching for/i.test(line)).join('\n')}`)
      })
      await waitForConsumer(async () => (await readFile(h.env.CLAUDE_CODE_DEBUG_LOGS_DIR!, 'utf8').catch(() => ''))
        .split('\n').some(line => line.includes('ConfigChange:project_settings') && line.includes('completed with status 0')))
      await Bun.sleep(200)
      pty.write('observe reloaded settings\r')
      await waitForConsumer(() => m.requests.some(request =>
        request.path === '/v1/messages' && request.body?.model === 'claude-sonnet-4-6' && JSON.stringify(request.body).includes('observe reloaded settings'),
      ), 30_000)
      const events = await hookInputs(trace)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ hook_event_name: 'ConfigChange', source: 'project_settings' })
      const debug = await readFile(h.env.CLAUDE_CODE_DEBUG_LOGS_DIR!, 'utf8')
      expect(debug).toContain('ConfigChange:project_settings')
      expect(debug).toContain('completed with status 0')
      expect(m.requests.some(request => request.body?.model === 'claude-sonnet-4-6' && JSON.stringify(request.body).includes('WP2_CONFIG_RELOADED'))).toBe(true)
    } finally { await pty.kill().catch(() => {}) }
  }, 45_000)

  test('updates cwd env and watch paths from CwdChanged', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const next = join(h.project, 'next-cwd')
    const watched = join(next, 'cwd-watched.env')
    await mkdir(next, { recursive: true })
    const trace = join(h.home, 'cwd-success.jsonl')
    await replaceProjectSettings(h, { hooks: {
      CwdChanged: [{ hooks: [consumerHook(trace, 'success', {
        systemMessage: 'WP2_CWD_STDOUT',
        hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [watched] },
      })] }],
    } })
    const second = createResponseGate()
    m.enqueue(
      { type: 'tool_use', id: 'cwd-change', name: 'Bash', input: { command: `cd ${quote(next)}`, description: 'Change real shell cwd' } },
      { type: 'tool_use', id: 'cwd-observe', name: 'Bash', gate: second, input: { command: `printf 'CWD=%s ENV=%s' "$PWD" "$WP2_CWD_MARKER"`, description: 'Observe cwd and canonical env' } },
      { type: 'text', text: 'CWD_SUCCESS_DONE' },
    )
    await replaceProjectSettings(h, { hooks: {
      CwdChanged: [{ hooks: [{ type: 'command', command: tracingCommand(trace, JSON.stringify({
        systemMessage: 'WP2_CWD_STDOUT',
        hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [watched] },
      }), `printf 'export WP2_CWD_MARKER=CWD_ENV_OK\\n' >> "$CLAUDE_ENV_FILE"`) }] }],
    } })
    const running = createFormLauncher('dist').runPrint([
      '-p', 'change cwd then observe it', '--allowedTools', 'Bash', '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    await waitForConsumer(async () => (await hookInputs(trace)).length === 1)
    second.release()
    const result = await running
    expect(result.code, result.err).toBe(0)
    expect(result.out).toContain('WP2_CWD_STDOUT')
    expect(result.out).toContain('CWD_SUCCESS_DONE')
    const events = await hookInputs(trace)
    expect(events[0]).toMatchObject({ hook_event_name: 'CwdChanged', old_cwd: await realpath(h.project), new_cwd: await realpath(next) })
    const finalRequest = JSON.stringify(m.requests.at(-1)?.body)
    expect(finalRequest).toContain(`CWD=${await realpath(next)}`)
    expect(finalRequest).toContain('ENV=CWD_ENV_OK')
    expect(result.out).toContain('cwd-watched.env')
  }, 45_000)

  test('watches literal and dynamic FileChanged paths', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    h.env.CLAUDE_CODE_DEBUG_LOGS_DIR = join(h.home, 'file-debug.log')
    const literal = join(h.project, 'literal.env')
    const dynamic = join(h.project, 'dynamic.env')
    const trace = join(h.home, 'file-success.jsonl')
    await writeFile(literal, 'initial')
    await writeFile(dynamic, 'initial')
    const output = JSON.stringify({
      systemMessage: 'WP2_FILE_STDOUT',
      hookSpecificOutput: { hookEventName: 'FileChanged', watchPaths: [dynamic] },
    })
    await replaceProjectSettings(h, { hooks: {
      FileChanged: [{ matcher: 'literal.env|dynamic.env', hooks: [{ type: 'command', command: tracingCommand(trace, output,
        `printf 'export WP2_FILE_MARKER=FILE_ENV_OK\\n' >> "$CLAUDE_ENV_FILE"`) }] }],
    } })
    const first = createResponseGate()
    const second = createResponseGate()
    const third = createResponseGate()
    m.enqueue(
      { type: 'tool_use', id: 'file-literal', name: 'Bash', gate: first, input: { command: `printf literal > ${quote(literal)}`, description: 'Change literal watched file' } },
      { type: 'tool_use', id: 'file-dynamic', name: 'Bash', gate: second, input: { command: `printf dynamic > ${quote(dynamic)}`, description: 'Change dynamic watched file' } },
      { type: 'tool_use', id: 'file-env', name: 'Bash', gate: third, input: { command: `printf 'FILE_ENV=%s' "$WP2_FILE_MARKER"`, description: 'Observe file hook env' } },
      { type: 'text', text: 'FILE_SUCCESS_DONE' },
    )
    let streamed = ''
    const running = createFormLauncher('dist').runPrint([
      '-p', 'write watched files then observe env', '--allowedTools', 'Bash', '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events', '--debug',
    ], h, m.url, chunk => { streamed += chunk })
    await Bun.sleep(300)
    first.release()
    await waitForConsumer(async () => (await hookInputs(trace)).some(input => String(input.file_path).endsWith('/literal.env')) && streamed.includes('"subtype":"hook_response"'))
    await Bun.sleep(700)
    second.release()
    await waitForConsumer(async () => (await hookInputs(trace)).some(input => String(input.file_path).endsWith('/dynamic.env'))).catch(error => {
      third.release()
      throw error
    })
    third.release()
    const result = await running
    expect(result.code, result.err).toBe(0)
    const events = await hookInputs(trace)
    const realEvents = await Promise.all(events.map(async input => [await realpath(String(input.file_path)), input.event]))
    expect(new Set(realEvents.map(value => JSON.stringify(value)))).toEqual(new Set([
      JSON.stringify([await realpath(literal), 'change']),
      JSON.stringify([await realpath(dynamic), 'change']),
    ]))
    expect(events.some(input => input.file_path === dynamic)).toBe(true)
    expect(result.out).toContain('WP2_FILE_STDOUT')
    expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('FILE_ENV=FILE_ENV_OK')
  }, 45_000)

  test('emits eager lazy include and compact InstructionsLoaded', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    h.env.CLAUDE_CODE_DEBUG_LOGS_DIR = join(h.home, 'instructions-debug.log')
    const trace = join(h.home, 'instructions-success.jsonl')
    await mkdir(join(h.project, 'included'), { recursive: true })
    await mkdir(join(h.project, 'lazy'), { recursive: true })
    await writeFile(join(h.project, 'CLAUDE.md'), 'EAGER_MEMORY\n@included/CLAUDE.md\n')
    await writeFile(join(h.project, 'included', 'CLAUDE.md'), 'INCLUDED_MEMORY')
    await writeFile(join(h.project, 'lazy', 'CLAUDE.md'), 'LAZY_MEMORY')
    await writeFile(join(h.project, 'lazy', 'file.txt'), 'lazy trigger')
    await replaceProjectSettings(h, { preferredNotifChannel: 'notifications_disabled', hooks: {
      InstructionsLoaded: [{ matcher: 'session_start|include|nested_traversal|compact', hooks: [consumerHook(trace, 'success', { systemMessage: 'WP2_INSTRUCTIONS_STDOUT' })] }],
    } })
    m.setRouter(request => {
      const messages = request.body?.messages
      const latest = JSON.stringify(Array.isArray(messages) ? messages.at(-1) : undefined)
      if (latest.includes('observe lazy instructions')) return { type: 'text', text: 'LAZY_OBSERVED' }
      return { type: 'text', text: 'COMPACT_SUMMARY' }
    })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40, extraArgs: ['--debug', '--allowedTools', 'Read'] })
    try {
      await pty.waitFor('/effort', 30_000)
      await waitForConsumer(async () => {
        const events = await hookInputs(trace)
        return events.some(input => input.load_reason === 'session_start') && events.some(input => input.load_reason === 'include')
      }).catch(async error => {
        throw new Error(`${String(error)}\n${stripAnsi(pty.rawOutput())}\ntrace=${await readFile(trace, 'utf8').catch(() => '')}\ndebug=${(await readFile(h.env.CLAUDE_CODE_DEBUG_LOGS_DIR!, 'utf8').catch(() => '')).split('\n').filter(line => /ConfigChange|InstructionsLoaded|Detected change|Hook |hook blocked|syntax|Watching for/i.test(line)).join('\n')}`)
      })
      pty.write('@lazy/file.txt observe lazy instructions\r')
      await pty.waitFor('LAZY_OBSERVED', 30_000).catch(error => {
        const requests = m.requests.map(request => JSON.stringify(request.body).slice(-800)).join('\n')
        throw new Error(`${String(error)}\nrequests=${requests}\noutput=${stripAnsi(pty.rawOutput()).slice(-4000)}`)
      })
      await waitForConsumer(async () => (await hookInputs(trace)).some(input => input.load_reason === 'nested_traversal')).catch(async error => {
        throw new Error(`${String(error)}\ntrace=${JSON.stringify(await hookInputs(trace))}\nrequests=${m.requests.map(request => JSON.stringify(request.body).includes('LAZY_MEMORY'))}`)
      })
      pty.write('/compact\r')
      await pty.waitFor('Compacted', 30_000).catch(async error => {
        throw new Error(`${String(error)}\ndebug=${await readFile(h.env.CLAUDE_CODE_DEBUG_LOGS_DIR!, 'utf8').catch(() => '')}`)
      })
      await waitForConsumer(async () => (await hookInputs(trace)).some(input => input.load_reason === 'compact'))
      const events = await hookInputs(trace)
      expect(events.map(input => input.load_reason)).toEqual(expect.arrayContaining(['session_start', 'include', 'nested_traversal', 'compact']))
      expect(events.filter(input => input.load_reason === 'session_start')).toHaveLength(1)
      const debug = await readFile(h.env.CLAUDE_CODE_DEBUG_LOGS_DIR!, 'utf8')
      expect(debug).toContain('InstructionsLoaded:')
      expect(debug).toContain('completed with status 0')
      expect(JSON.stringify(m.requests.map(request => request.body))).toContain('LAZY_MEMORY')
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)
})

async function runConfigChangeFailure(failure: ConsumerFailure): Promise<void> {
  await setup({})
  const h = sandbox!
  const m = mock!
  const trace = join(h.home, `config-${failure}.jsonl`)
  const debugPath = join(h.home, `config-${failure}.debug.log`)
  h.env.CLAUDE_CODE_DEBUG_LOGS_DIR = debugPath
  const marker = `WP2_CONFIG_${failure}`
  const configHook = failure === 'exit-code-failure'
    ? { type: 'command' as const, command: tracingCommand(trace, '', `if [ -f '${trace}.nonblock' ]; then printf ordinary >&2; exit 1; else printf blocked >&2; exit 2; fi`) }
    : consumerHook(trace, failure, { continue: true, systemMessage: 'LATE_CONFIG_STDOUT' })
  await replaceProjectSettings(h, { hooks: {
    ConfigChange: [{ matcher: 'project_settings', hooks: [configHook] }],
  } })
  m.setRouter(() => ({ type: 'text', text: `DONE_${failure}` }))
  const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40, extraArgs: ['--debug'] })
  try {
    await pty.waitFor('/effort', 30_000)
    await waitForConsumer(async () => (await readFile(debugPath, 'utf8').catch(() => '')).includes('Watching for changes in setting files'))
    await Bun.sleep(300)
    await replaceProjectSettings(h, { hooks: {
      ConfigChange: [{ matcher: 'project_settings', hooks: [configHook] }],
      UserPromptSubmit: promptContextHook(marker),
    } })
    await waitForConsumer(async () => (await hookInputs(trace)).length >= 1)
    if (failure === 'resource-unregister-failure') {
      await pty.kill()
      await writeFile(`${trace}.release`, 'release')
      await Bun.sleep(300)
      expect(stripAnsi(pty.rawOutput())).not.toContain('LATE_CONFIG_STDOUT')
      expect(m.requests.filter(request => JSON.stringify(request.body).includes(marker))).toHaveLength(0)
      return
    }
    await waitForConsumer(async () => (await readFile(debugPath, 'utf8').catch(() => ''))
      .split('\n').some(line => line.includes('ConfigChange:project_settings') && /completed with status|cancelled/.test(line)))
    await Bun.sleep(200)
    pty.write(`observe ${failure}\r`)
    await waitForConsumer(() => m.requests.some(request =>
      request.path === '/v1/messages' && request.body?.model === 'claude-sonnet-4-6' && JSON.stringify(request.body).includes(`observe ${failure}`),
    ), 30_000)
    const bodies = m.requests.map(request => JSON.stringify(request.body))
    const reloaded = bodies.some(body => body.includes(marker))
    expect(reloaded).toBe(failure !== 'exit-code-failure')
    expect(stripAnsi(pty.rawOutput())).not.toContain('LATE_CONFIG_STDOUT')
    if (failure === 'exit-code-failure') {
      const nonBlockingTrace = trace
      const nonBlockingMarker = 'WP2_CONFIG_EXIT_NONBLOCKING'
      await writeFile(`${trace}.nonblock`, '1')
      await replaceProjectSettings(h, { hooks: {
        ConfigChange: [{ matcher: 'project_settings', hooks: [configHook] }],
        UserPromptSubmit: promptContextHook(nonBlockingMarker),
      } })
      await waitForConsumer(async () => (await hookInputs(nonBlockingTrace)).length === 2)
      await waitForConsumer(async () => (await readFile(debugPath, 'utf8').catch(() => ''))
        .split('\n').filter(line => line.includes('ConfigChange:project_settings') && /completed with status|cancelled/.test(line)).length >= 2)
      pty.write('observe nonblocking exit\r')
      await waitForConsumer(() => m.requests.some(request => JSON.stringify(request.body).includes(nonBlockingMarker)))
    }
  } finally {
    await writeFile(`${trace}.release`, 'release').catch(() => {})
    await pty.kill().catch(() => {})
  }
}

async function runCwdFailure(failure: ConsumerFailure): Promise<void> {
  await setup({})
  const h = sandbox!
  const m = mock!
  const next = join(h.project, `cwd-${failure}`)
  await mkdir(next, { recursive: true })
  const trace = join(h.home, `cwd-${failure}.jsonl`)
  const stale = join(h.home, `stale-${failure}`)
  const output = {
    systemMessage: `LATE_CWD_${failure}`,
    hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [stale] },
  }
  const hook = consumerHook(trace, failure, output)
  await replaceProjectSettings(h, { hooks: { CwdChanged: [{ hooks: [hook] }] } })
  if (failure === 'resource-unregister-failure') {
    m.setRouter(() => ({ type: 'tool_use', id: 'cwd-resource', name: 'Bash', input: { command: `cd ${quote(next)}`, description: 'Change cwd before owner disposal' } }))
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, extraArgs: ['--allowedTools', 'Bash'] })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('change cwd and dispose\r')
      await waitForConsumer(() => existsSync(`${trace}.started`))
      await pty.kill()
      await writeFile(`${trace}.release`, 'release')
      await Bun.sleep(300)
      expect(stripAnsi(pty.rawOutput())).not.toContain(`LATE_CWD_${failure}`)
      expect((await hookInputs(trace)).every(input => input.new_cwd !== h.project)).toBe(true)
      return
    } finally {
      await writeFile(`${trace}.release`, 'release').catch(() => {})
      await pty.kill().catch(() => {})
    }
  }
  const observe = createResponseGate()
  m.enqueue(
    { type: 'tool_use', id: 'cwd-failure', name: 'Bash', input: { command: `cd ${quote(next)}`, description: 'Change cwd despite hook failure' } },
    { type: 'tool_use', id: 'cwd-failure-observe', name: 'Bash', gate: observe, input: { command: `printf 'CWD=%s ENV=%s' "$PWD" "$WP2_CWD_MARKER"`, description: 'Observe latest cwd and env' } },
    { type: 'text', text: `CWD_${failure}_DONE` },
  )
  const running = createFormLauncher('dist').runPrint([
    '-p', 'change cwd despite hook failure', '--allowedTools', 'Bash', '--permission-mode', 'bypassPermissions',
    '--output-format', 'stream-json', '--verbose', '--include-hook-events',
  ], h, m.url)
  await waitForConsumer(async () => (await hookInputs(trace)).length >= 1)
  observe.release()
  const result = await running
  expect(result.code, result.err).toBe(0)
  const finalRequest = JSON.stringify(m.requests.at(-1)?.body)
  expect(finalRequest).toContain(`CWD=${await realpath(next)}`)
  expect(finalRequest).not.toContain('ENV=STALE')
  expect(result.out).not.toContain(`LATE_CWD_${failure}`)
  expect(existsSync(stale)).toBe(false)
}

async function runFileFailure(failure: ConsumerFailure): Promise<void> {
  await setup({})
  const h = sandbox!
  const m = mock!
  const literal = join(h.project, `literal-${failure}.env`)
  await writeFile(literal, 'initial')
  const trace = join(h.home, `file-${failure}.jsonl`)
  const output = { systemMessage: `LATE_FILE_${failure}`, hookSpecificOutput: { hookEventName: 'FileChanged', watchPaths: [] } }
  await replaceProjectSettings(h, { hooks: {
    FileChanged: [{ matcher: `literal-${failure}.env`, hooks: [consumerHook(trace, failure, output)] }],
  } })
  if (failure === 'resource-unregister-failure') {
    const finalResponse = createResponseGate()
    m.enqueue(
      { type: 'tool_use', id: 'file-resource', name: 'Bash', input: { command: `printf changed > ${quote(literal)}`, description: 'Trigger file hook before disposal' } },
      { type: 'text', text: 'FILE_RESOURCE_DONE', gate: finalResponse },
    )
    const proc = Bun.spawn([process.execPath, await distMainPath(),
      '-p', 'change watched file and dispose', '--allowedTools', 'Bash', '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], {
      cwd: h.project,
      env: { ...h.env, ANTHROPIC_API_KEY: MOCK_API_KEY, ANTHROPIC_BASE_URL: m.url },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    })
    await proc.stdin.end()
    const output = new Response(proc.stdout).text()
    try {
      await waitForConsumer(() => existsSync(`${trace}.started`), 15_000)
      proc.kill()
      await proc.exited
      await writeFile(`${trace}.release`, 'release')
      const firstOutput = await output
      expect(firstOutput).not.toContain('"type":"result"')
      expect(await hookInputs(trace)).toHaveLength(1)
      await replaceProjectSettings(h, {})
      m.setRouter(() => ({ type: 'text', text: 'FILE_OWNER_B_DONE' }))
      const secondOwner = await createFormLauncher('dist').runPrint([
        '-p', 'observe clean owner B', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
      ], h, m.url)
      expect(secondOwner.code, secondOwner.err).toBe(0)
      expect(secondOwner.out).toContain('FILE_OWNER_B_DONE')
      expect(secondOwner.out).not.toContain(`LATE_FILE_${failure}`)
      return
    } finally {
      finalResponse.release()
      await writeFile(`${trace}.release`, 'release').catch(() => {})
      if (proc.exitCode === null) proc.kill()
    }
  }
  const second = createResponseGate()
  const third = createResponseGate()
  m.enqueue(
    { type: 'tool_use', id: 'file-failure-first', name: 'Bash', input: { command: `printf first > ${quote(literal)}`, description: 'Trigger failed file hook' } },
    { type: 'tool_use', id: 'file-failure-second', name: 'Bash', gate: second, input: { command: `printf second > ${quote(literal)}`, description: 'Verify watcher survives failure' } },
    { type: 'tool_use', id: 'file-failure-env', name: 'Bash', gate: third, input: { command: `printf 'FILE_ENV=%s' "$WP2_FILE_MARKER"`, description: 'Observe no late file env' } },
    { type: 'text', text: `FILE_${failure}_DONE` },
  )
  const running = createFormLauncher('dist').runPrint([
    '-p', 'verify watcher survives hook failure', '--allowedTools', 'Bash', '--permission-mode', 'bypassPermissions',
    '--output-format', 'stream-json', '--verbose', '--include-hook-events',
  ], h, m.url)
  await waitForConsumer(async () => (await hookInputs(trace)).length >= 1, 15_000)
  await Bun.sleep(700)
  second.release()
  await waitForConsumer(async () => (await hookInputs(trace)).length >= 2, 15_000).catch(error => {
    third.release()
    throw error
  })
  third.release()
  const result = await running
  expect(result.code, result.err).toBe(0)
  expect(await hookInputs(trace)).toHaveLength(2)
  expect(result.out).not.toContain(`LATE_FILE_${failure}`)
  expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('FILE_ENV=')
}

async function runInstructionsFailure(failure: ConsumerFailure): Promise<void> {
  await setup({})
  const h = sandbox!
  const m = mock!
  const trace = join(h.home, `instructions-${failure}.jsonl`)
  await mkdir(join(h.project, 'included'), { recursive: true })
  await writeFile(join(h.project, 'CLAUDE.md'), `EAGER_${failure}\n@included/CLAUDE.md\n`)
  await writeFile(join(h.project, 'included', 'CLAUDE.md'), `INCLUDED_${failure}`)
  await replaceProjectSettings(h, { hooks: {
    InstructionsLoaded: [{ matcher: 'session_start|include', hooks: [consumerHook(trace, failure, { systemMessage: `LATE_INSTRUCTIONS_${failure}` })] }],
  } })
  if (failure === 'resource-unregister-failure') {
    m.setRouter(() => ({ type: 'text', text: 'RESOURCE_INSTRUCTIONS_DONE' }))
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
    try {
      await pty.waitFor('/effort', 30_000)
      await waitForConsumer(() => existsSync(`${trace}.started`))
      await pty.kill()
      await writeFile(`${trace}.release`, 'release')
      await Bun.sleep(300)
      expect(stripAnsi(pty.rawOutput())).not.toContain(`LATE_INSTRUCTIONS_${failure}`)
      expect((await hookInputs(trace)).length).toBeLessThanOrEqual(2)
      expect(await readFile(join(h.project, 'CLAUDE.md'), 'utf8')).toContain(`EAGER_${failure}`)
      return
    } finally {
      await writeFile(`${trace}.release`, 'release').catch(() => {})
      await pty.kill().catch(() => {})
    }
  }
  m.enqueue({ type: 'text', text: `INSTRUCTIONS_${failure}_DONE` })
  const result = await createFormLauncher('dist').runPrint([
    '-p', 'load instructions despite observational hook failure', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
  ], h, m.url)
  expect(result.code, result.err).toBe(0)
  const events = await hookInputs(trace)
  expect(events.map(input => input.load_reason).sort()).toEqual(['include', 'session_start'])
  expect(JSON.stringify(m.requests.at(-1)?.body)).toContain(`EAGER_${failure}`)
  expect(JSON.stringify(m.requests.at(-1)?.body)).toContain(`INCLUDED_${failure}`)
  expect(JSON.stringify(m.requests.at(-1)?.body)).not.toContain(`LATE_INSTRUCTIONS_${failure}`)
}

describe('WP2-D real dist workspace failure consumers', () => {
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    `ConfigChange failure preserves coherent reload: %s`, runConfigChangeFailure, 45_000)
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    `CwdChanged failure keeps latest cwd: %s`, runCwdFailure, 45_000)
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    `FileChanged failure preserves current watcher: %s`, runFileFailure, 45_000)
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    `InstructionsLoaded failure stays observational: %s`, runInstructionsFailure, 45_000)
})

async function runDirectoryAddedSlashFailure(failure: ConsumerFailure): Promise<void> {
  await setup({ globalConfig: {
    customApiKeyResponses: { approved: ['mock-key'] },
    messageIdleNotifThresholdMs: 0,
    companionMuted: true,
  } })
  const h = sandbox!
  const m = mock!
  const trace = join(h.home, `slash-directory-${failure}.jsonl`)
  const directory = join(h.home, `slash-directory-${failure}`)
  await mkdir(directory, { recursive: true })
  const marker = `LATE_DIRECTORY_${failure}`
  await replaceProjectSettings(h, { hooks: {
    DirectoryAdded: [{ matcher: 'slash_command', hooks: [consumerHook(trace, failure, { systemMessage: marker })] }],
  } })
  m.setRouter(() => ({ type: 'text', text: `DIRECTORY_${failure}_DONE` }))
  const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40, extraArgs: ['--verbose'] })
  try {
    await pty.waitFor('/effort', 30_000)
    const offset = pty.rawOutput().length
    pty.write(`/add-dir ${directory}\r`)
    await waitForConsumer(() => stripAnsi(pty.rawOutput()).includes('Yes,forthissession'), 30_000)
    pty.write('\r')
    await pty.waitFor('Added', 30_000)
    await waitForConsumer(async () => (await hookInputs(trace)).length >= 1)
    if (failure === 'resource-unregister-failure') {
      pty.write('observe retained directory\r')
      await waitForConsumer(() => m.requests.some(request =>
        request.path === '/v1/messages' && request.body?.model === 'claude-sonnet-4-6' && JSON.stringify(request.body).includes('observe retained directory'),
      ), 30_000)
      pty.write('/clear\r')
      await Bun.sleep(300)
      await writeFile(`${trace}.release`, 'release')
      await Bun.sleep(300)
    }
    if (failure !== 'resource-unregister-failure') {
      pty.write('observe retained directory\r')
      await waitForConsumer(() => m.requests.some(request =>
        request.path === '/v1/messages' && request.body?.model === 'claude-sonnet-4-6' && JSON.stringify(request.body).includes('observe retained directory'),
      ), 30_000)
    }
    expect(stripAnsi(pty.rawOutput()).split(marker)).toHaveLength(1)
    expect(JSON.stringify(m.requests.at(-1)?.body)).toContain(directory)
    expect(await hookInputs(trace)).toHaveLength(1)
    expect(stripAnsi(pty.rawOutput()).split('not-json').length).toBeLessThanOrEqual(2)
  } finally {
    await writeFile(`${trace}.release`, 'release').catch(() => {})
    await pty.kill().catch(() => {})
  }
}

describe('WP2-D real dist DirectoryAdded slash failures', () => {
  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure', 'resource-unregister-failure'] as const)(
    'DirectoryAdded failure does not roll back directory: %s', runDirectoryAddedSlashFailure, 60_000)
})

describe('WP2-D real dist worktree success and failure matrix', () => {
  test('creates validated hook worktree without git fallback', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    execFileSync('git', ['init', '-q', h.project])
    const worktree = join(h.home, 'validated-hook-worktree')
    const trace = join(h.home, 'create-success.jsonl')
    await replaceProjectSettings(h, { hooks: {
      WorktreeCreate: [{ hooks: [{ type: 'command', command: tracingCommand(trace, worktree, `mkdir -p ${quote(worktree)}`) }] }],
    } })
    m.enqueue(
      { type: 'tool_use', id: 'create-success', name: 'EnterWorktree', input: { name: 'validated' } },
      { type: 'tool_use', id: 'create-success-cwd', name: 'Bash', input: { command: 'pwd', description: 'Observe hook worktree cwd' } },
      { type: 'text', text: 'CREATE_VALIDATED_DONE' },
    )
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'create and observe hook worktree', '--allowedTools', 'EnterWorktree,Bash', '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(result.code, result.err).toBe(0)
    expect((await hookInputs(trace))[0]).toMatchObject({ hook_event_name: 'WorktreeCreate', name: 'validated' })
    expect(JSON.stringify(m.requests.at(-1)?.body)).toContain(await realpath(worktree))
    expect(existsSync(join(h.project, '.claude', 'worktrees'))).toBe(false)
    expect(await activeSessions(h)).toEqual([expect.objectContaining({ worktreePath: await realpath(worktree) })])
  }, 30_000)

  test.each(['invalid-hook-failure', 'timeout-abort-failure'] as const)('WorktreeCreate failure preserves session: %s', async failure => {
    await setup({})
    const h = sandbox!
    const m = mock!
    execFileSync('git', ['init', '-q', h.project])
    const worktree = join(h.home, `create-${failure}`)
    const trace = join(h.home, `create-${failure}.jsonl`)
    const command = failure === 'invalid-hook-failure'
      ? tracingCommand(trace, 'not-json')
      : tracingCommand(trace, worktree, `sleep 0.3; mkdir -p ${quote(worktree)}`)
    await replaceProjectSettings(h, { hooks: {
      WorktreeCreate: [{ hooks: [{ type: 'command', ...(failure === 'timeout-abort-failure' ? { timeout: 0.05 } : {}), command }] }],
    } })
    m.enqueue(
      { type: 'tool_use', id: 'create-failure', name: 'EnterWorktree', input: { name: failure } },
      { type: 'text', text: `CREATE_${failure}_DONE` },
    )
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'reject invalid worktree hook', '--allowedTools', 'EnterWorktree', '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    await Bun.sleep(400)
    expect(result.code, result.err).toBe(0)
    expect(JSON.stringify(m.requests.at(-1)?.body)).toMatch(/WorktreeCreate hook (failed|returned)/)
    expect(await activeSessions(h)).toEqual([])
    expect(existsSync(join(h.project, '.claude', 'worktrees'))).toBe(false)
    expect(existsSync(worktree)).toBe(false)
  }, 30_000)

  test('WorktreeCreate failure preserves session: resource-unregister-failure', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    execFileSync('git', ['init', '-q', h.project])
    const worktree = join(h.home, 'create-resource-worktree')
    const trace = join(h.home, 'create-resource.jsonl')
    await replaceProjectSettings(h, { hooks: {
      WorktreeCreate: [{ hooks: [consumerHook(trace, 'resource-unregister-failure', { worktreePath: worktree })] }],
    } })
    m.enqueue(
      { type: 'tool_use', id: 'create-resource', name: 'EnterWorktree', input: { name: 'resource' } },
      { type: 'text', text: 'UNEXPECTED_CREATE_COMPLETION' },
    )
    const proc = Bun.spawn([process.execPath, await distMainPath(),
      '-p', 'dispose pending worktree create', '--allowedTools', 'EnterWorktree', '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], { cwd: h.project, env: { ...h.env, ANTHROPIC_API_KEY: MOCK_API_KEY, ANTHROPIC_BASE_URL: m.url }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    await proc.stdin.end()
    const output = new Response(proc.stdout).text()
    try {
      await waitForConsumer(() => existsSync(`${trace}.started`))
      proc.kill()
      await proc.exited
      await writeFile(`${trace}.release`, 'release')
      expect(await output).not.toContain('UNEXPECTED_CREATE_COMPLETION')
      expect(await activeSessions(h)).toEqual([])
      expect(existsSync(join(h.project, '.claude', 'worktrees'))).toBe(false)
    } finally {
      await writeFile(`${trace}.release`, 'release').catch(() => {})
      if (proc.exitCode === null) proc.kill()
    }
  }, 30_000)

  test.each(['invalid-hook-failure', 'exit-code-failure', 'timeout-abort-failure'] as const)('WorktreeRemove failure preserves recovery: %s', async failure => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const worktree = join(h.home, `remove-${failure}`)
    const createTrace = join(h.home, `remove-create-${failure}.jsonl`)
    const removeTrace = join(h.home, `remove-${failure}.jsonl`)
    const removeCommand = failure === 'invalid-hook-failure'
      ? tracingCommand(removeTrace, 'not-json')
      : failure === 'exit-code-failure'
        ? tracingCommand(removeTrace, '', `printf remove-failed >&2; exit 1`)
        : tracingCommand(removeTrace, '', `sleep 0.3; rm -rf ${quote(worktree)}`)
    await replaceProjectSettings(h, { hooks: {
      WorktreeCreate: [{ hooks: [{ type: 'command', command: tracingCommand(createTrace, worktree, `mkdir -p ${quote(worktree)}`) }] }],
      WorktreeRemove: [{ hooks: [{ type: 'command', ...(failure === 'timeout-abort-failure' ? { timeout: 0.05 } : {}), command: removeCommand }] }],
    } })
    m.enqueue(
      { type: 'tool_use', id: 'remove-create', name: 'EnterWorktree', input: { name: `remove-${failure}` } },
      { type: 'tool_use', id: 'remove-failure', name: 'ExitWorktree', input: { action: 'remove', discard_changes: true } },
      { type: 'text', text: `REMOVE_${failure}_DONE` },
    )
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'preserve recoverable worktree', '--allowedTools', 'EnterWorktree,ExitWorktree', '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    await Bun.sleep(400)
    expect(result.code, result.err).toBe(0)
    expect(existsSync(worktree)).toBe(true)
    expect(await activeSessions(h)).toHaveLength(1)
    expect(JSON.stringify(m.requests.at(-1)?.body)).not.toContain('Exited and removed worktree')
    expect(JSON.stringify(m.requests.at(-1)?.body)).not.toContain('exiting anyway')
  }, 30_000)

  test('WorktreeRemove failure preserves recovery: resource-unregister-failure', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const worktree = join(h.home, 'remove-resource-worktree')
    const trace = join(h.home, 'remove-resource.jsonl')
    await replaceProjectSettings(h, { hooks: {
      WorktreeCreate: [{ hooks: [{ type: 'command', command: `cat >/dev/null; mkdir -p ${quote(worktree)}; printf '%s' ${quote(worktree)}` }] }],
      WorktreeRemove: [{ hooks: [consumerHook(trace, 'resource-unregister-failure', {})] }],
    } })
    m.enqueue(
      { type: 'tool_use', id: 'remove-resource-create', name: 'EnterWorktree', input: { name: 'resource' } },
      { type: 'tool_use', id: 'remove-resource-exit', name: 'ExitWorktree', input: { action: 'remove', discard_changes: true } },
      { type: 'text', text: 'UNEXPECTED_REMOVE_COMPLETION' },
    )
    const proc = Bun.spawn([process.execPath, await distMainPath(),
      '-p', 'dispose pending worktree removal', '--allowedTools', 'EnterWorktree,ExitWorktree', '--permission-mode', 'bypassPermissions',
      '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], { cwd: h.project, env: { ...h.env, ANTHROPIC_API_KEY: MOCK_API_KEY, ANTHROPIC_BASE_URL: m.url }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    await proc.stdin.end()
    const output = new Response(proc.stdout).text()
    try {
      await waitForConsumer(() => existsSync(`${trace}.started`))
      proc.kill()
      await proc.exited
      await writeFile(`${trace}.release`, 'release')
      expect(await output).not.toContain('UNEXPECTED_REMOVE_COMPLETION')
      expect(existsSync(worktree)).toBe(true)
      expect(await activeSessions(h)).toHaveLength(1)
    } finally {
      await writeFile(`${trace}.release`, 'release').catch(() => {})
      if (proc.exitCode === null) proc.kill()
    }
  }, 30_000)
})
