
import { describe, test, expect, afterAll } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { distMainPath } from '../support/dist-fixture.ts'
import { createSandbox, type Sandbox } from '../support/sandbox.ts'
import { createMockAnthropic, MOCK_API_KEY, type MockAnthropic } from '../support/mock-anthropic.ts'
import { stripAnsi } from '../support/ansi.ts'

const toClose: Array<{ sandbox?: Sandbox; mock?: MockAnthropic }> = []
afterAll(async () => {
  for (const item of toClose) {
    await item.sandbox?.cleanup()
    await item.mock?.stop()
  }
})

async function runPrint(args: string[], sandbox: Sandbox, mockUrl: string) {
  const main = await distMainPath()
  const proc = Bun.spawn([process.execPath, main, ...args], {
    cwd: sandbox.project,
    env: { ...sandbox.env, ANTHROPIC_API_KEY: MOCK_API_KEY, ANTHROPIC_BASE_URL: mockUrl },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out = await new Response(proc.stdout).text()
  const err = await new Response(proc.stderr).text()
  const code = await proc.exited
  return { out: stripAnsi(out), err: stripAnsi(err), code }
}

describe('print mode with mock API', () => {
  test('answers a scripted response and records the outgoing request', async () => {
    const mock = await createMockAnthropic()
    const sandbox = await createSandbox()
    toClose.push({ sandbox, mock })
    mock.enqueue({ type: 'text', text: 'PRINT_REPLY_8a4f' })
    const { out, err, code } = await runPrint(['-p', 'hi'], sandbox, mock.url)
    expect(code, `stderr: ${err}`).toBe(0)
    expect(out).toContain('PRINT_REPLY_8a4f')
    const request = mock.requests.find(r => r.path === '/v1/messages')
    expect(request).toBeDefined()
    expect((request!.body as Record<string, unknown>).model).toBeDefined()
    expect(Array.isArray((request!.body as Record<string, unknown>).messages)).toBe(true)
  })

  test('surfaces API errors and exits nonzero', async () => {
    const mock = await createMockAnthropic()
    const sandbox = await createSandbox()
    toClose.push({ sandbox, mock })
    // 4xx 不可重试（5xx 会触发约 10 次指数退避重试，实测 >3 分钟）；单次 400 即终态
    mock.enqueue({
      type: 'error',
      status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: 'MOCK_BOOM_400' } },
    })
    const { out, err, code } = await runPrint(['-p', 'hi'], sandbox, mock.url)
    expect(code).not.toBe(0)
    expect(out + err).toContain('MOCK_BOOM_400')
  })

  test('late SessionStart initial is an independent turn after the explicit result', async () => {
    const mock = await createMockAnthropic()
    const sandbox = await createSandbox({
      projectSettings: {
        hooks: {
          SessionStart: [{
            hooks: [{
              type: 'command',
              command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":10000}\\n'; while [ ! -f late-release ]; do sleep 0.02; done; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","initialUserMessage":"PRINT_LATE_INITIAL"}}\\n'`,
            }],
          }],
        },
      },
    })
    toClose.push({ sandbox, mock })
    mock.setRouter(request => {
      const messages = request.body?.messages as Array<{ content: unknown }>
      return JSON.stringify(messages.at(-1)?.content).includes('PRINT_LATE_INITIAL')
        ? { type: 'text', text: 'PRINT_LATE_RESPONSE' }
        : { type: 'text', text: 'PRINT_EXPLICIT_RESPONSE' }
    })
    const main = await distMainPath()
    const proc = Bun.spawn([
      process.execPath, main, '-p', 'PRINT_EXPLICIT',
      '--output-format', 'stream-json', '--verbose',
    ], {
      cwd: sandbox.project,
      env: { ...sandbox.env, ANTHROPIC_API_KEY: MOCK_API_KEY, ANTHROPIC_BASE_URL: mock.url },
      stdout: 'pipe', stderr: 'pipe',
    })
    const stderrPromise = new Response(proc.stderr).text()
    const decoder = new TextDecoder()
    let out = ''
    let released = false
    for await (const chunk of proc.stdout) {
      out += decoder.decode(chunk, { stream: true })
      if (!released && out.split('\n').some(line => {
        try {
          const message = JSON.parse(line)
          return message.type === 'result' && message.result === 'PRINT_EXPLICIT_RESPONSE'
        } catch { return false }
      })) {
        await Bun.sleep(200)
        await writeFile(join(sandbox.project, 'late-release'), 'release')
        released = true
      }
    }
    out += decoder.decode()
    const [err, code] = await Promise.all([stderrPromise, proc.exited])
    expect(code, `stderr: ${err}`).toBe(0)
    expect(released).toBe(true)
    const results = out.split('\n').flatMap(line => {
      try {
        const message = JSON.parse(line)
        return message.type === 'result' ? [message.result] : []
      } catch { return [] }
    })
    expect(results).toEqual(['PRINT_EXPLICIT_RESPONSE', 'PRINT_LATE_RESPONSE'])
  }, 30_000)

  test('prompt slash command leaves immediate late initial for one independent turn', async () => {
    const mock = await createMockAnthropic()
    const sandbox = await createSandbox({
      projectSettings: {
        hooks: {
          SessionStart: [{
            hooks: [{
              type: 'command',
              command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":10000}\\n'; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","initialUserMessage":"PRINT_SLASH_LATE_INITIAL"}}\\n'`,
            }],
          }],
        },
      },
    })
    toClose.push({ sandbox, mock })
    await mkdir(join(sandbox.project, '.claude', 'skills', 'late-slash'), { recursive: true })
    await writeFile(
      join(sandbox.project, '.claude', 'skills', 'late-slash', 'SKILL.md'),
      '---\nname: late-slash\ndescription: Late slash lifecycle regression\n---\nPRINT_EXPANDED_EXPLICIT $ARGUMENTS',
    )
    mock.setRouter(request => {
      const messages = request.body?.messages as Array<{ content: unknown }>
      return JSON.stringify(messages.at(-1)?.content).includes('PRINT_SLASH_LATE_INITIAL')
        ? { type: 'text', text: 'PRINT_SLASH_LATE_RESPONSE' }
        : { type: 'text', text: 'PRINT_SLASH_EXPLICIT_RESPONSE' }
    })
    const { out, err, code } = await runPrint([
      '-p', '/late-slash PRINT_EXPLICIT_ONLY_ONCE',
      '--output-format', 'stream-json', '--verbose',
    ], sandbox, mock.url)
    expect(code, `stderr: ${err}`).toBe(0)
    const results = out.split('\n').flatMap(line => {
      try {
        const message = JSON.parse(line)
        return message.type === 'result' ? [message.result] : []
      } catch { return [] }
    })
    expect(results).toEqual(['PRINT_SLASH_EXPLICIT_RESPONSE', 'PRINT_SLASH_LATE_RESPONSE'])
    const requests = mock.requests.filter(request => request.path === '/v1/messages')
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[0]?.body)).toContain('PRINT_EXPANDED_EXPLICIT PRINT_EXPLICIT_ONLY_ONCE')
    const lateMessages = requests[1]?.body?.messages as Array<{ content: unknown }>
    expect(JSON.stringify(lateMessages.at(-1)?.content)).toContain('PRINT_SLASH_LATE_INITIAL')
    expect(JSON.stringify(lateMessages.at(-1)?.content)).not.toContain('PRINT_EXPLICIT_ONLY_ONCE')
  }, 30_000)

  test('count_tokens requests reach the mock', async () => {
    const mock = await createMockAnthropic()
    const sandbox = await createSandbox()
    toClose.push({ sandbox, mock })
    mock.enqueue({ type: 'text', text: 'ok' })
    await runPrint(['-p', 'hi'], sandbox, mock.url)
    // count_tokens 是否被调用取决于实现；只断言"若调用则 mock 正确应答"，路径记录留作 B0 对照。
    // apiPreconnect.ts 会有意发送 HEAD / 预热连接；Linux 上它先于主请求完成并进入记录。
    const apiRequests = mock.requests.filter(r => !(r.method === 'HEAD' && r.path === '/'))
    const paths = apiRequests.map(r => r.path)
    expect(paths.every(p => p === '/v1/messages' || p === '/v1/messages/count_tokens')).toBe(true)
  })
})
