import { afterEach, describe, expect, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createMockAnthropic, type MockAnthropic } from '../support/mock-anthropic.ts'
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

describe('WP2-A dist CLI and print evidence', () => {
  test('stream-json emits async started, progress, response, then result with owner output', async () => {
    await setup({ hooks: {
      UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":15000}\\n'; printf 'PRINT_PROGRESS_ONE\\n'; sleep 1.2; printf 'PRINT_PROGRESS_TWO\\n'; while [ ! -f print-async-release ]; do sleep 0.05; done; printf '{"systemMessage":"PRINT_ASYNC_DONE"}\\n'; printf done > print-async-done`,
      }] }],
      Stop: [{ hooks: [{
        type: 'command',
        command: `cat >/dev/null; if [ ! -f print-stop-once ]; then printf once > print-stop-once; while [ ! -f print-async-done ]; do sleep 0.05; done; sleep 0.05; printf '{"decision":"block","reason":"PRINT_ASYNC_DELIVER"}'; fi`,
      }] }],
    } })
    const h = sandbox!
    const m = mock!
    m.enqueue(
      { type: 'text', text: 'PRINT_ASYNC_FIRST_MODEL' },
      { type: 'text', text: 'PRINT_ASYNC_FINAL_MODEL' },
    )
    let stdoutBuffer = ''
    let released = false
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'observe print async hooks', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url, async chunk => {
      stdoutBuffer += chunk
      const lines = stdoutBuffer.split('\n')
      stdoutBuffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line) continue
        const message = JSON.parse(line) as { subtype?: string; output?: string }
        if (
          !released && message.subtype === 'hook_progress' &&
          message.output?.includes('PRINT_PROGRESS_TWO')
        ) {
          released = true
          await writeFile(join(h.project, 'print-async-release'), 'release')
        }
      }
    })
    expect(result.code).toBe(0)
    const messages = result.out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as {
      type: string; subtype?: string; hook_event?: string; hook_id?: string
      session_id?: string; output?: string; outcome?: string; exit_code?: number
    })
    const promptHooks = messages.filter(message => message.hook_event === 'UserPromptSubmit')
    const subtypes = promptHooks.map(message => message.subtype)
    expect(released).toBe(true)
    const started = subtypes.indexOf('hook_started')
    const progressOne = promptHooks.findIndex(message =>
      message.subtype === 'hook_progress' && message.output?.includes('PRINT_PROGRESS_ONE'),
    )
    const progressTwo = promptHooks.findIndex(message =>
      message.subtype === 'hook_progress' && message.output?.includes('PRINT_PROGRESS_TWO'),
    )
    const response = subtypes.indexOf('hook_response')
    const resultIndex = messages.findIndex(message => message.type === 'result')
    expect(started).toBeGreaterThanOrEqual(0)
    expect(progressOne).toBeGreaterThan(started)
    expect(progressTwo).toBeGreaterThan(progressOne)
    expect(response).toBeGreaterThan(progressTwo)
    expect(messages.findIndex(message => message === promptHooks[response])).toBeLessThan(resultIndex)
    expect(promptHooks[progressOne]?.output).toContain('PRINT_PROGRESS_ONE')
    expect(promptHooks[progressTwo]?.output).toContain('PRINT_PROGRESS_TWO')
    expect(promptHooks[response]).toMatchObject({ outcome: 'success', exit_code: 0 })
    expect(promptHooks[response]?.output).toContain('PRINT_ASYNC_DONE')
    expect(new Set(promptHooks.map(message => message.hook_id)).size).toBe(1)
    const owner = (messages[resultIndex] as { session_id?: string }).session_id
    expect(owner).toBeTruthy()
    for (const message of promptHooks) expect(message.session_id).toBe(owner)
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success' })
    expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('PRINT_ASYNC_DONE')
  }, 30_000)

  test('stream-json emits started and command-error response before result', async () => {
    await setup({ hooks: {
      UserPromptSubmit: [{ hooks: [{
        type: 'command', command: "cat >/dev/null; printf 'PRINT_COMMAND_ERROR' >&2; exit 1",
      }] }],
    } })
    const h = sandbox!
    const m = mock!
    m.enqueue({ type: 'text', text: 'PRINT_COMMAND_ERROR_DONE' })
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'observe print command error', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(result.code).toBe(0)
    const messages = result.out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as {
      type: string; subtype?: string; hook_event?: string
      session_id?: string; output?: string; outcome?: string; exit_code?: number
    })
    const started = messages.findIndex(message => message.subtype === 'hook_started')
    const response = messages.findIndex(message => message.subtype === 'hook_response')
    const resultIndex = messages.findIndex(message => message.type === 'result')
    expect(started).toBeGreaterThanOrEqual(0)
    expect(response).toBeGreaterThan(started)
    expect(resultIndex).toBeGreaterThan(response)
    expect(messages[response]).toMatchObject({ outcome: 'error', exit_code: 1 })
    expect(messages[response]?.output).toContain('PRINT_COMMAND_ERROR')
    expect(messages[response]?.session_id).toBe((messages[resultIndex] as { session_id?: string }).session_id)
  }, 30_000)

  test('stream-json bounds generator schema and malformed output without exposing secrets', async () => {
    const schemaSecret = 'PRINT_GENERATOR_SCHEMA_SECRET_' + 's'.repeat(2_000)
    const malformedSecret = 'PRINT_GENERATOR_MALFORMED_SECRET_' + 'm'.repeat(2_000)
    const expectedDiagnostic = 'Invalid hook output: expected JSON matching the hook output schema'
    await setup({ hooks: {
      UserPromptSubmit: [{ hooks: [{
        type: 'command',
        command: `input=$(cat); if [[ "$input" == *VALID_PRINT_GENERATOR* ]]; then printf '%s\\n' '{"systemMessage":"VALID_PRINT_GENERATOR_OUTPUT"}'; elif [[ "$input" == *SCHEMA_PRINT_GENERATOR* ]]; then printf '{"continue":1,"secret":"%s"}\\n' "$WP2_PRINT_GENERATOR_SCHEMA_SECRET"; else printf '{"systemMessage":"%s"\\n' "$WP2_PRINT_GENERATOR_MALFORMED_SECRET"; fi`,
      }] }],
    } })
    const h = sandbox!
    const m = mock!
    h.env.WP2_PRINT_GENERATOR_SCHEMA_SECRET = schemaSecret
    h.env.WP2_PRINT_GENERATOR_MALFORMED_SECRET = malformedSecret
    for (const prompt of ['VALID_PRINT_GENERATOR', 'SCHEMA_PRINT_GENERATOR', 'MALFORMED_PRINT_GENERATOR']) {
      m.enqueue({ type: 'text', text: `MODEL_${prompt}_DONE` })
      const result = await createFormLauncher('dist').runPrint([
        '-p', prompt, '--output-format', 'stream-json', '--verbose', '--include-hook-events',
      ], h, m.url)
      expect(result.code).toBe(0)
      const messages = result.out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as {
        type: string; subtype?: string; hook_event?: string; output?: string
        stdout?: string; stderr?: string; outcome?: string
      })
      const response = messages.find(message =>
        message.subtype === 'hook_response' && message.hook_event === 'UserPromptSubmit',
      )
      expect(response).toBeDefined()
      if (prompt === 'VALID_PRINT_GENERATOR') {
        expect(response).toMatchObject({ outcome: 'success' })
        expect(JSON.stringify(response)).toContain('VALID_PRINT_GENERATOR_OUTPUT')
        continue
      }
      const secret = prompt === 'SCHEMA_PRINT_GENERATOR' ? schemaSecret : malformedSecret
      expect(response).toMatchObject({
        outcome: 'error',
        output: expectedDiagnostic,
        stdout: '',
        stderr: expectedDiagnostic,
      })
      expect(JSON.stringify(response).length).toBeLessThan(500)
      expect(result.out).not.toContain(secret)
      expect(result.out).not.toContain('Hook JSON output validation failed')
      expect(result.out).not.toContain('Expected schema')
    }
  }, 30_000)

  test('stream-json bounds OutsideREPL HTTP schema and malformed output secrets', async () => {
    const schemaSecret = 'PRINT_HTTP_SCHEMA_SECRET_' + 's'.repeat(2_000)
    const malformedSecret = 'PRINT_HTTP_MALFORMED_SECRET_' + 'm'.repeat(2_000)
    const expectedDiagnostic = 'Invalid hook output: expected JSON matching the hook output schema'
    const server = Bun.serve({
      port: 0,
      fetch: async request => {
        const input = await request.text()
        return new Response(
          input.includes('SCHEMA_PRINT_HTTP')
            ? JSON.stringify({ continue: 1, secret: schemaSecret })
            : `{"systemMessage":"${malformedSecret}"`,
          { headers: { 'content-type': 'application/json' } },
        )
      },
    })
    try {
      await setup({ hooks: {
        StopFailure: [{ hooks: [{
          type: 'http', url: `http://127.0.0.1:${server.port}`,
        }] }],
      } })
      const h = sandbox!
      const m = mock!
      for (const prompt of ['SCHEMA_PRINT_HTTP', 'MALFORMED_PRINT_HTTP']) {
        m.enqueue({
          type: 'error', status: 400,
          body: { type: 'error', error: { type: 'invalid_request_error', message: `ORIGINAL_${prompt}` } },
        })
        const result = await createFormLauncher('dist').runPrint([
          '-p', prompt, '--output-format', 'stream-json', '--verbose', '--include-hook-events',
        ], h, m.url)
        expect(result.code).not.toBe(0)
        const messages = result.out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as {
          type: string; subtype?: string; hook_event?: string; output?: string
          stdout?: string; stderr?: string; outcome?: string
        })
        const response = messages.find(message =>
          message.subtype === 'hook_response' && message.hook_event === 'StopFailure',
        )
        expect(response).toMatchObject({
          outcome: 'error',
          output: expectedDiagnostic,
          stdout: '',
          stderr: expectedDiagnostic,
        })
        expect(JSON.stringify(response).length).toBeLessThan(500)
        expect(result.out).not.toContain(
          prompt === 'SCHEMA_PRINT_HTTP' ? schemaSecret : malformedSecret,
        )
        expect(result.out).not.toContain('Hook JSON output validation failed')
        expect(result.out).not.toContain('Expected schema')
        expect(JSON.stringify(messages.at(-1))).toContain(`ORIGINAL_${prompt}`)
      }
    } finally {
      server.stop(true)
    }
  }, 30_000)

  test('StopFailure response precedes error result without rewriting API error', async () => {
    await setup({ hooks: {
      StopFailure: [{ matcher: '*', hooks: [{ type: 'command', command: 'cat >/dev/null' }] }],
    } })
    const h = sandbox!
    const m = mock!
    m.enqueue({
      type: 'error', status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: 'PRINT_STOP_FAILURE_ORIGINAL' } },
    })
    const result = await createFormLauncher('dist').runPrint([
      '-p', 'trigger failure', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ], h, m.url)
    expect(result.code).not.toBe(0)
    const messages = result.out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as {
      type: string; subtype?: string; hook_event?: string; errors?: string[]
    })
    const startedIndex = messages.findIndex(message =>
      message.subtype === 'hook_started' && message.hook_event === 'StopFailure',
    )
    const hookIndex = messages.findIndex(message =>
      message.subtype === 'hook_response' && message.hook_event === 'StopFailure',
    )
    const resultIndex = messages.findIndex(message => message.type === 'result')
    expect(startedIndex).toBeGreaterThanOrEqual(0)
    expect(hookIndex).toBeGreaterThan(startedIndex)
    expect(resultIndex).toBeGreaterThan(hookIndex)
    expect(JSON.stringify(messages[resultIndex])).toContain('PRINT_STOP_FAILURE_ORIGINAL')
  }, 30_000)

  test('interactive PTY records prompt then Stop with real dist', async () => {
    const trace = join(process.env.TMPDIR ?? '/tmp', `wp2-interactive-${Date.now()}.log`)
    await setup({ hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: `printf 'UserPromptSubmit\n' >> '${trace}'` }] }],
      Stop: [{ hooks: [{ type: 'command', command: `printf 'Stop\n' >> '${trace}'` }] }],
    } })
    const h = sandbox!
    const m = mock!
    m.setRouter(request => {
      const model = request.body?.model
      return typeof model === 'string' && model.includes('haiku')
        ? { type: 'text', text: 'HAIKU_AUX_OK' }
        : null
    })
    m.enqueue({ type: 'text', text: 'INTERACTIVE_WP2_DONE' })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('run interactive hook trace\r')
      await pty.waitFor('INTERACTIVE_WP2_DONE', 30_000)
      pty.write('/exit\r')
      await pty.exited()
      const events = (await readFile(trace, 'utf8')).trim().split('\n')
      expect(events).toEqual(['UserPromptSubmit', 'Stop'])
    } finally {
      await pty.kill().catch(() => {})
      await rm(trace, { force: true })
    }
  }, 45_000)
})
