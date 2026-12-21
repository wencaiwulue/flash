import { afterEach, describe, expect, test } from 'bun:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createMockAnthropic, type MockAnthropic } from '../support/mock-anthropic.ts'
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
      penguinModeOrgEnabled: true,
    },
  })
  sandbox.env.CLAUDE_CODE_MAX_RETRIES = '0'
  sandbox.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
}

async function enableOfflineFastMode(h: Sandbox): Promise<void> {
  h.env.CLAUDE_CODE_OAUTH_TOKEN = 'offline-fast-mode-fixture'
  h.env.ANTHROPIC_API_KEY = ''
}

async function waitForOutput(
  pty: { rawOutput(): string },
  expected: string,
  timeoutMs: number,
  offset = 0,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let output = ''
  while (Date.now() < deadline) {
    output = stripAnsi(pty.rawOutput().slice(offset))
    if (output.replace(/\s/g, '').includes(expected.replace(/\s/g, ''))) return
    await Bun.sleep(20)
  }
  expect(output).toContain(expected)
}

function traceHook(event: 'PreModelSwitch' | 'PostModelSwitch', trace: string) {
  return {
    type: 'command' as const,
    command: `input=$(cat); printf '%s\\n' "$input" >> '${trace}'; if [ '${event}' = 'PostModelSwitch' ]; then printf '{"hookSpecificOutput":{"hookEventName":"PostModelSwitch","additionalContext":"CLI_POST"}}'; fi`,
  }
}

async function inputs(trace: string): Promise<Array<Record<string, unknown>>> {
  return (await readFile(trace, 'utf8').catch(() => '')).trim().split('\n')
    .filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

async function waitForInputCount(trace: string, count: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while ((await inputs(trace)).length < count) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} inputs in ${trace}`)
    await Bun.sleep(20)
  }
}

function jsonLines(out: string): Array<Record<string, unknown>> {
  return out.trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

function occurrence(text: string, token: string): number {
  return text.split(token).length - 1
}

function mainRequestWithPrompt(m: MockAnthropic, prompt: string) {
  return m.requests.find(request =>
    request.path === '/v1/messages' &&
    request.body?.output_config === undefined &&
    JSON.stringify(request.body).includes(prompt),
  )
}

async function waitForMainRequest(m: MockAnthropic, prompt: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const request = mainRequestWithPrompt(m, prompt)
    if (request) return request
    await Bun.sleep(20)
  }
  throw new Error(`Timed out waiting for model request: ${prompt}`)
}

describe('WP2-C real dist CLI and PTY', () => {
  test('print same-model apply_flag_settings applies other flags without Pre/Post/model rewrite', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const pre = join(h.project, 'print-flags-pre.jsonl')
    const post = join(h.project, 'print-flags-post.jsonl')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre)] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    m.enqueue({ type: 'text', text: 'PRINT_FLAGS_DONE' })
    const messages = [
      { type: 'control_request', request_id: 'flags-allow', request: {
        subtype: 'apply_flag_settings', settings: { model: 'claude-opus-4-6', verbose: true },
      } },
      { type: 'control_request', request_id: 'settings-allow', request: { subtype: 'get_settings' } },
      { type: 'control_request', request_id: 'flags-same', request: {
        subtype: 'apply_flag_settings', settings: { model: 'claude-opus-4-6', verbose: false },
      } },
      { type: 'control_request', request_id: 'settings-same', request: { subtype: 'get_settings' } },
      { type: 'user', session_id: '', parent_tool_use_id: null, message: {
        role: 'user', content: 'verify print flags',
      } },
    ]
    const result = await createFormLauncher('dist').runPrint([
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    ], h, m.url, undefined, `${messages.map(message => JSON.stringify(message)).join('\n')}\n`)
    expect(result.code).toBe(0)
    const output = jsonLines(result.out)
    for (const id of ['flags-allow', 'flags-same']) {
      expect(output.find(message => message.type === 'control_response' &&
        (message.response as { request_id?: string })?.request_id === id)).toMatchObject({
        response: { subtype: 'success', request_id: id },
      })
    }
    const settings = output.find(message => message.type === 'control_response' &&
      (message.response as { request_id?: string })?.request_id === 'settings-same')
    expect(JSON.stringify(settings)).toContain('"verbose":false')
    expect(JSON.stringify(settings)).toContain('"model":"claude-opus-4-6"')
    expect(await inputs(pre)).toHaveLength(1)
    expect(await inputs(post)).toHaveLength(1)
    expect(m.requests.at(-1)?.body?.model).toBe('claude-opus-4-6')
    expect(occurrence(JSON.stringify(m.requests.at(-1)?.body), 'Set model to')).toBe(1)
  }, 60_000)

  test('/model ask accept/cancel, same-value no-op, cache fields and Post next request', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const pre = join(h.project, 'pre.jsonl')
    const post = join(h.project, 'post.jsonl')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre), {
        type: 'command',
        command: `input=$(cat); case "$input" in *'"to_model":"claude-opus-4-6"'*) printf '{"hookSpecificOutput":{"hookEventName":"PreModelSwitch","permissionDecision":"ask","permissionDecisionReason":"CLI_ASK"}}' ;; *) printf '{"hookSpecificOutput":{"hookEventName":"PreModelSwitch","permissionDecision":"allow"}}' ;; esac`,
      }] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    m.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (body.includes('third real request')) return { type: 'text', text: 'CLI_THIRD' }
      if (body.includes('second real request')) return {
        type: 'text', text: 'CLI_SECOND',
        usage: { input_tokens: 10_000, output_tokens: 100 },
      }
      if (body.includes('first real request')) return { type: 'text', text: 'CLI_FIRST' }
      return { type: 'text', text: 'CLI_AUX' }
    })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40 })
    try {
      await waitForOutput(pty, '/effort', 30_000)
      let offset = pty.rawOutput().length
      pty.write('/model opus\r')
      await waitForOutput(pty, 'CLI_ASK', 30_000, offset)
      pty.write('\x1b[B')
      await Bun.sleep(50)
      pty.write('\r')
      await Bun.sleep(200)
      expect((await inputs(post)).length).toBe(0)

      offset = pty.rawOutput().length
      pty.write('/model opus\r')
      await waitForInputCount(pre, 2)
      await Bun.sleep(50)
      offset = pty.rawOutput().length
      pty.write('\r')
      await waitForOutput(pty, 'Set model', 30_000, offset)
      await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      pty.write('/model opus\r')
      await Bun.sleep(200)
      offset = pty.rawOutput().length
      pty.write('first real request\r')
      await waitForOutput(pty, 'CLI_FIRST', 30_000, offset)
      await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      const firstRequest = mainRequestWithPrompt(m, 'first real request')
      expect(JSON.stringify(firstRequest?.body)).toContain('CLI_POST')
      offset = pty.rawOutput().length
      pty.write('second real request\r')
      await waitForOutput(pty, 'CLI_SECOND', 30_000, offset)
      await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      offset = pty.rawOutput().length
      pty.write('/model haiku\r')
      await waitForOutput(pty, 'Set model', 30_000, offset)
      await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      offset = pty.rawOutput().length
      pty.write('third real request\r')
      await waitForOutput(pty, 'CLI_THIRD', 30_000, offset)
      await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      const preInputs = await inputs(pre)
      expect(preInputs.length).toBe(3)
      expect(preInputs[0]).toMatchObject({
        source: 'command', to_model: 'claude-opus-4-6', context_tokens: 0,
        prompt_cache_warm: false, cache_ttl: '5m',
      })
      expect(preInputs[2]).toMatchObject({
        to_model: 'claude-haiku-4-5', prompt_cache_warm: true,
      })
      expect(Number(preInputs[2]?.context_tokens)).toBeGreaterThan(0)
      expect(Number(preInputs[2]?.estimated_cache_write_usd)).toBeGreaterThan(0)
      expect((await inputs(post)).map(input => input.source)).toEqual(['command', 'command'])
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test.each([
    { name: 'picker', source: 'picker' },
    { name: 'config', source: 'picker' },
    { name: 'fast', source: 'command' },
  ])('$name entrance runs Pre and Post at the real next request', async ({ name, source }) => {
    await setup({})
    const h = sandbox!
    const m = mock!
    if (name === 'fast') await enableOfflineFastMode(h)
    const pre = join(h.project, `${name}-pre.jsonl`)
    const post = join(h.project, `${name}-post.jsonl`)
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre)] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    m.setRouter(request => ({
      type: 'text',
      text: JSON.stringify(request.body).includes(`${name} next request`)
        ? `${name.toUpperCase()}_MODEL_DONE`
        : `${name}_AUX`,
    }))
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40 })
    try {
      await waitForOutput(pty, '/effort', 30_000)
      let offset = pty.rawOutput().length
      if (name === 'picker') {
        pty.write('/model\r')
        await waitForOutput(pty, 'Select m', 30_000, offset)
        offset = pty.rawOutput().length
        pty.write('\x1b[B')
        await Bun.sleep(50)
        pty.write('\x1b[B')
        await Bun.sleep(50)
        pty.write('\r')
        await waitForOutput(pty, 'Set model', 30_000, offset)
        await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      } else if (name === 'config') {
        pty.write('/config\r')
        await waitForOutput(pty, 'Search settings', 30_000, offset)
        pty.write('model')
        await Bun.sleep(200)
        pty.write('\r')
        await Bun.sleep(50)
        offset = pty.rawOutput().length
        pty.write(' ')
        await waitForOutput(pty, 'Select m', 30_000, offset)
        pty.write('\x1b[B')
        await Bun.sleep(50)
        pty.write('\x1b[B')
        await Bun.sleep(50)
        pty.write('\r')
        await waitForInputCount(pre, 1)
        await Bun.sleep(200)
        pty.write('\r')
        await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      } else {
        pty.write('/fast on\r')
        await waitForInputCount(pre, 1)
        await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      }
      const deadline = Date.now() + 10_000
      while ((await inputs(pre)).length === 0 && Date.now() < deadline) await Bun.sleep(20)
      expect((await inputs(pre)).at(-1)).toMatchObject({ source })
      offset = pty.rawOutput().length
      pty.write(`${name} next request\r`)
      await waitForMainRequest(m, `${name} next request`)
      await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      const nextRequest = mainRequestWithPrompt(m, `${name} next request`)
      expect(JSON.stringify(nextRequest?.body)).toContain('CLI_POST')
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('meta+o fast picker passes real warm-cache messages to picker Pre', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    await enableOfflineFastMode(h)
    const pre = join(h.project, 'fast-picker-pre.jsonl')
    const post = join(h.project, 'fast-picker-post.jsonl')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre)] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    m.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (body.includes('fast picker next request')) {
        return { type: 'text', text: 'FAST_PICKER_DONE' }
      }
      if (body.includes('warm the real transcript')) {
        return { type: 'text', text: 'FAST_PICKER_WARM' }
      }
      return { type: 'text', text: 'FAST_PICKER_AUX' }
    })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40 })
    try {
      await waitForOutput(pty, '/effort', 30_000)
      let offset = pty.rawOutput().length
      pty.write('warm the real transcript\r')
      await waitForMainRequest(m, 'warm the real transcript')
      await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      offset = pty.rawOutput().length
      pty.write('\x1bo')
      await waitForOutput(pty, 'Fast mode (research preview)', 30_000, offset)
      offset = pty.rawOutput().length
      pty.write('\t')
      await Bun.sleep(50)
      pty.write('\r')
      await waitForInputCount(pre, 1)
      await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      expect((await inputs(pre)).at(-1)).toMatchObject({
        source: 'picker', cache_ttl: '1h', prompt_cache_warm: true,
      })
      expect(Number((await inputs(pre)).at(-1)?.context_tokens)).toBeGreaterThan(0)
      offset = pty.rawOutput().length
      pty.write('fast picker next request\r')
      await waitForMainRequest(m, 'fast picker next request')
      await waitForOutput(pty, '? for shortcuts', 30_000, offset)
      const nextRequest = mainRequestWithPrompt(m, 'fast picker next request')
      expect(JSON.stringify(nextRequest?.body)).toContain('CLI_POST')
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('resume restores the transcript model, skips Pre and emits resume Post', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    m.setRouter(request => {
      const body = JSON.stringify(request.body)
      if (body.includes('resume now')) return { type: 'text', text: 'RESUME_DONE' }
      if (body.includes('seed resume')) return { type: 'text', text: 'RESUME_SEED' }
      return { type: 'text', text: 'RESUME_AUX' }
    })
    const seed = await createFormLauncher('dist').runPrint([
      '-p', 'seed resume', '--model', 'opus', '--output-format', 'json',
    ], h, m.url)
    expect(seed.code).toBe(0)
    const sessionId = jsonLines(seed.out)[0]?.session_id as string
    const pre = join(h.project, 'resume-pre.jsonl')
    const post = join(h.project, 'resume-post.jsonl')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre)] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    const pty = await createFormLauncher('dist').spawnRepl({
      sandbox: h,
      mockUrl: m.url,
      cols: 140,
      rows: 40,
      extraArgs: ['--resume', sessionId],
    })
    try {
      await pty.waitFor('/effort', 30_000)
      pty.write('resume now\r')
      await waitForMainRequest(m, 'resume now')
      await waitForInputCount(post, 1)
      expect(await Bun.file(pre).exists()).toBe(false)
      expect((await inputs(post)).at(-1)).toMatchObject({
        source: 'resume', requested_model: 'claude-opus-4-6', to_model: 'claude-opus-4-6',
      })
      const resumeRequest = mainRequestWithPrompt(m, 'resume now')
      expect(resumeRequest?.body?.model).toBe('claude-opus-4-6')
      expect(JSON.stringify(resumeRequest?.body)).toContain('CLI_POST')
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)

  test('plan runtime transition emits auto Post without Pre', async () => {
    await setup({})
    const h = sandbox!
    const m = mock!
    const pre = join(h.project, 'plan-pre.jsonl')
    const post = join(h.project, 'plan-post.jsonl')
    await writeFile(join(h.project, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreModelSwitch: [{ hooks: [traceHook('PreModelSwitch', pre)] }],
      PostModelSwitch: [{ hooks: [traceHook('PostModelSwitch', post)] }],
    } }))
    m.setRouter(request => {
      const model = request.body?.model
      if (typeof model === 'string' && model.includes('haiku')) {
        return { type: 'text', text: 'PLAN_HAIKU_DONE' }
      }
      return { type: 'text', text: 'PLAN_AUTO_DONE' }
    })
    const pty = await createFormLauncher('dist').spawnRepl({ sandbox: h, mockUrl: m.url, cols: 140, rows: 40 })
    try {
      await waitForOutput(pty, '/effort', 30_000)
      let offset = pty.rawOutput().length
      pty.write('/model haiku\r')
      await waitForOutput(pty, 'Set model', 30_000, offset)
      offset = pty.rawOutput().length
      pty.write('before plan\r')
      await waitForMainRequest(m, 'before plan')
      offset = pty.rawOutput().length
      pty.write('\x1b[Z')
      await Bun.sleep(500)
      pty.write('\r')
      await Bun.sleep(100)
      pty.write('\x1b[Z')
      await waitForInputCount(post, 1)
      offset = pty.rawOutput().length
      pty.write('inside plan\r')
      await waitForInputCount(post, 2)
      await waitForMainRequest(m, 'inside plan')
      const postInputs = await inputs(post)
      expect(postInputs.at(-1)).toMatchObject({
        source: 'auto', requested_model: null, to_model: 'claude-sonnet-4-6',
      })
      expect((await inputs(pre)).every(input => input.source !== 'auto')).toBe(true)
      pty.write('/exit\r')
      await pty.exited()
    } finally { await pty.kill().catch(() => {}) }
  }, 60_000)
})
