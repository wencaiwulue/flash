
import { describe, test, expect, afterAll } from 'bun:test'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import stripAnsi from 'strip-ansi'
import { distMainPath } from '../support/dist-fixture.ts'
import { createSandbox, type Sandbox } from '../support/sandbox.ts'
import { createMockAnthropic, createResponseGate, MOCK_API_KEY, type MockAnthropic } from '../support/mock-anthropic.ts'
import { spawnPty, type PtySession } from '../support/pty-driver.ts'

const toClose: Array<{ sandbox?: Sandbox; mock?: MockAnthropic; session?: PtySession }> = []
afterAll(async () => {
  for (const item of toClose) {
    await item.session?.kill().catch(() => {})
    await item.sandbox?.cleanup()
    await item.mock?.stop()
  }
})

// 预置 customApiKeyResponses（normalizeApiKeyForConfig = apiKey.slice(-20)，'mock-key' 全长即截断值，
// 证据：src/utils/authPortable.ts:17、src/utils/config.ts:1107、src/interactiveHelpers.tsx:283）
// 使 "Do you want to use this API key?" 对话框不再出现，REPL 启动完全确定。
function approvedKeyConfig(): Record<string, unknown> {
  return { customApiKeyResponses: { approved: [MOCK_API_KEY] }, companionMuted: true }
}

// haiku 辅助请求（如话题命名）统一应答，主请求回落到 enqueue 队列
function routeHaikuAux(mock: MockAnthropic): void {
  mock.setRouter(request => {
    const model = (request.body as Record<string, unknown> | null)?.model
    return typeof model === 'string' && model.includes('haiku')
      ? { type: 'text', text: 'HAIKU_AUX_OK' }
      : null
  })
}

async function startRepl(options: { gateFinalDisplay?: boolean } = {}) {
  const mock = await createMockAnthropic()
  routeHaikuAux(mock)
  const sandbox = await createSandbox({ globalConfig: approvedKeyConfig() })
  const trace = join(sandbox.home, 'message-display-trace.jsonl')
  const debugFile = join(sandbox.home, 'repl-debug.txt')
  const releaseFinal = join(sandbox.home, 'release-message-display-final')
  if (options.gateFinalDisplay !== undefined) {
    const script = join(sandbox.home, 'message-display-hook.ts')
    await writeFile(script, `
      import { appendFile } from 'node:fs/promises'
      const input = await Bun.stdin.json()
      const trace = process.argv[2]!
      const release = process.argv[3]
      process.on('SIGTERM', () => {})
      await appendFile(trace, JSON.stringify(input) + '\\n')
      if (input.final && release) {
        for (;;) {
          if (await Bun.file(release).exists()) break
          await Bun.sleep(25)
        }
        await appendFile(trace, JSON.stringify({ type: 'final_return', message_id: input.message_id }) + '\\n')
      }
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'MessageDisplay',
          displayContent: input.delta.toUpperCase(),
        },
      }))
    `)
    await writeFile(join(sandbox.home, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        MessageDisplay: [{ hooks: [{
          type: 'command',
          command: [process.execPath, script, trace, options.gateFinalDisplay ? releaseFinal : '']
            .filter(Boolean).map(value => `'${value}'`).join(' '),
        }] }],
      },
    }))
  }
  const session = await spawnPty({
    cmd: [
      process.execPath,
      await distMainPath(),
      ...(options.gateFinalDisplay ? ['--debug-file', debugFile] : []),
    ],
    cwd: sandbox.project,
    // Interactive PTY behavior should not inherit the outer CI mode.
    env: { ...sandbox.env, CI: '', CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1', ANTHROPIC_API_KEY: MOCK_API_KEY, ANTHROPIC_BASE_URL: mock.url },
  })
  toClose.push({ session, sandbox, mock })

  // Ready 信号：状态栏 '/effort' 只在活跃 REPL 渲染（对话框/启动屏没有它）。
  await session.waitFor('/effort', 30_000)

  return { session, sandbox, mock, trace, debugFile, releaseFinal }
}

type DisplayTrace = { type?: string; final?: boolean; delta?: string; message_id?: string; turn_id?: string }
async function waitForDisplayTrace(
  path: string,
  predicate: (events: DisplayTrace[]) => boolean,
  timeoutMs = 15_000,
): Promise<DisplayTrace[]> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const events = await readFile(path, 'utf8').catch(() => '')
    const parsed = events.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as DisplayTrace)
    if (predicate(parsed)) return parsed
    if (Date.now() > deadline) throw new Error(`MessageDisplay trace timeout: ${events}`)
    await Bun.sleep(25)
  }
}

async function waitForDebugText(path: string, marker: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const debug = await readFile(path, 'utf8').catch(() => '')
    if (debug.includes(marker)) return
    if (Date.now() > deadline) throw new Error(`debug marker timeout: ${marker}`)
    await Bun.sleep(25)
  }
}

async function waitForMessageStopConsumed(path: string, messageId: string, timeoutMs = 15_000): Promise<void> {
  await waitForDebugText(path, `REPL message_stop consumed: message_id=${messageId}`, timeoutMs)
}

async function waitForOutputSince(
  session: PtySession,
  offset: number,
  pattern: RegExp | string,
  timeoutMs = 15_000,
  raw = false,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const output = session.rawOutput().slice(offset)
    const matchedOutput = raw ? output : stripAnsi(output)
    const matched = typeof pattern === 'string' ? matchedOutput.includes(pattern) : pattern.test(matchedOutput)
    if (matched) return matchedOutput
    if (Date.now() > deadline) throw new Error(`output timeout for ${pattern}:\n${output}`)
    await Bun.sleep(25)
  }
}

function expectReplacementFrames(output: string, token: string): void {
  const count = output.split(token).length - 1
  // Raw PTY logs may contain both the streaming preview and final assistant
  // replacement frames. Exactly 1–2 frames are one logical replacement, not
  // duplicate model messages; zero or more than two frames remain failures.
  expect(count).toBeGreaterThanOrEqual(1)
  expect(count).toBeLessThanOrEqual(2)
}

async function readTranscript(home: string): Promise<string> {
  const realHome = await realpath(home)
  const files = new Bun.Glob('.claude/projects/**/*.jsonl').scan({ cwd: realHome, onlyFiles: true, dot: true })
  let transcript = ''
  for await (const path of files) transcript += await readFile(join(realHome, path), 'utf8')
  return transcript
}

async function waitForTranscriptText(home: string, text: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if ((await readTranscript(home)).includes(text)) return
    if (Date.now() > deadline) throw new Error(`transcript timeout for cancellation barrier: ${text}`)
    await Bun.sleep(25)
  }
}

describe('REPL interaction', () => {
  test('submits input, renders scripted reply, exits via /exit', { timeout: 90_000 }, async () => {
    const { session, mock } = await startRepl()

    mock.enqueue({ type: 'text', text: 'REPL_REPLY_2e8b' })
    session.write('hello\r')
    await session.waitFor('REPL_REPLY_2e8b', 30_000)
    expect(mock.requests.some(r => r.path === '/v1/messages')).toBe(true)

    session.write('/exit\r')
    const exitCode = await session.exited()
    expect([0, 130, -1]).toContain(exitCode)
  })

  test('unknown slash command shows error and process stays alive', { timeout: 90_000 }, async () => {
    const { session } = await startRepl()

    try {
      session.write('/definitely-not-a-valid-command-xyz\r')
      await session.waitFor('Unknown skill:', 15_000)

      // 直接断言进程未提前退出；双 Ctrl+C 退出由独立用例覆盖。
      const exitedEarly = await Promise.race([
        session.exited().then(() => true),
        new Promise<false>(resolve => setTimeout(() => resolve(false), 300)),
      ])
      expect(exitedEarly).toBe(false)
    } catch (error) {
      console.error(`unknown-slash output:\n${session.rawOutput()}`)
      throw error
    } finally {
      await session.kill().catch(() => {})
    }
  })

  test('/exit command exits the REPL', { timeout: 90_000 }, async () => {
    const { session } = await startRepl()

    session.write('/exit\r')
    const exitCode = await session.exited()
    expect(exitCode).toBeDefined()
    expect([0, 130, -1]).toContain(exitCode)
  })

  test('double Ctrl+C exits REPL', { timeout: 90_000 }, async () => {
    const { session } = await startRepl()

    session.write('\x03')
    await new Promise(r => setTimeout(r, 300))
    session.write('\x03')

    const code = await session.exited()
    expect([0, 130, -1]).toContain(code)
  })
})

describe('REPL MessageDisplay', () => {
  test('completed assistant consumes the drained replacement without raw/duplicate output', { timeout: 90_000 }, async () => {
    const { session, mock } = await startRepl({ gateFinalDisplay: false })
    try {
      mock.enqueue({
        type: 'text',
        text: 'final_raw_one\nfinal_raw_two\n',
        textChunks: ['final_raw_one\n', 'final_raw_two\n'],
      })
      session.write('display completion\r')
      await session.waitFor('FINAL_RAW_TWO', 30_000)
      session.write('/exit\r')
      await session.exited()

      const output = session.rawOutput()
      expect(output).not.toContain('final_raw_one')
      expect(output).not.toContain('final_raw_two')
      expectReplacementFrames(output, 'FINAL_RAW_ONE')
      expectReplacementFrames(output, 'FINAL_RAW_TWO')
    } finally {
      await session.kill().catch(() => {})
    }
  })

  test('Escape after replacement preserves raw partial in transcript and the next request', { timeout: 90_000 }, async () => {
    const lateChunk = createResponseGate()
    const { session, sandbox, mock } = await startRepl({ gateFinalDisplay: false })
    try {
      mock.enqueue(
        {
          type: 'text',
          text: 'cancel_raw_partial\nlate_unused_raw\n',
          textChunks: ['cancel_raw_partial\n', 'late_unused_raw\n'],
          textChunkGates: [undefined, lateChunk],
        },
        { type: 'text', text: 'next_raw_reply\n' },
      )
      session.write('display cancellation\r')
      await session.waitFor('CANCEL_RAW_PARTIAL', 30_000)
      session.write('\x1b')
      await session.waitFor('Interrupted', 15_000)
      lateChunk.release()

      session.write('next request after cancellation\r')
      await session.waitFor('NEXT_RAW_REPLY', 30_000)
      session.write('/exit\r')
      await session.exited()

      const nextRequest = mock.requests.find(request =>
        JSON.stringify(request.body?.messages ?? null).includes('next request after cancellation'),
      )
      expect(nextRequest).toBeDefined()
      const nextRequestBody = JSON.stringify(nextRequest!.body)
      expect(nextRequestBody).toContain('cancel_raw_partial')
      expect(nextRequestBody).not.toContain('CANCEL_RAW_PARTIAL')
      const transcript = await readTranscript(sandbox.home)
      expect(transcript).toContain('cancel_raw_partial')
      expect(transcript).not.toContain('CANCEL_RAW_PARTIAL')
    } finally {
      lateChunk.release()
      await session.kill().catch(() => {})
    }
  })

  test('released old final cannot clear the new adapter or swallow its next delta', { timeout: 90_000 }, async () => {
    const newChunk = createResponseGate()
    const { session, sandbox, mock, trace, debugFile, releaseFinal } = await startRepl({ gateFinalDisplay: true })
    try {
      mock.enqueue(
        { type: 'text', text: 'old_raw_line\n', textChunks: ['old_raw_line\n'] },
        {
          type: 'text',
          text: 'new_raw_before\nnew_raw_after\n',
          textChunks: ['new_raw_before\n', 'new_raw_after\n'],
          textChunkGates: [undefined, newChunk],
        },
      )
      session.write('old gated final\r')
      await session.waitFor('OLD_RAW_LINE', 30_000)
      const oldEvents = await waitForDisplayTrace(trace, events => events.some(event => event.final))
      const oldMessageId = oldEvents.find(event => event.final)!.message_id

      session.write('\x1b')
      await waitForTranscriptText(sandbox.home, 'old_raw_line')
      session.write('new overlapping turn\r')
      const newEvents = await waitForDisplayTrace(trace, events =>
        events.some(event => !event.final && event.delta === 'new_raw_before\n' && event.message_id !== oldMessageId),
      )
      const newMessageId = newEvents.find(event =>
        !event.final && event.delta === 'new_raw_before\n' && event.message_id !== oldMessageId,
      )!.message_id

      await writeFile(releaseFinal, 'release')
      await waitForDisplayTrace(trace, events =>
        events.some(event => event.type === 'final_return' && event.message_id === oldMessageId),
      )
      await waitForMessageStopConsumed(debugFile, oldMessageId!)
      newChunk.release()
      await session.waitFor('NEW_RAW_BEFORE', 30_000)
      await session.waitFor('NEW_RAW_AFTER', 15_000)
      session.write('/exit\r')
      await session.exited()

      const output = session.rawOutput()
      expect(output).toContain('NEW_RAW_BEFORE')
      expect(output).toContain('NEW_RAW_AFTER')
      const events = await waitForDisplayTrace(trace, items => items.filter(item => item.final).length >= 2)
      expect(events.find(event => event.final)?.message_id).toBe(oldMessageId)
      expect(events.filter(event => event.final).at(-1)?.message_id).toBe(newMessageId)
      expect(newMessageId).not.toBe(oldMessageId)
    } finally {
      newChunk.release()
      await writeFile(releaseFinal, 'release').catch(() => {})
      await session.kill().catch(() => {})
    }
  })

  test.each([false, true])('multi-block assistant (tool=%s) finishes once per API message and preserves originals', { timeout: 90_000 }, async withTool => {
    const { session, sandbox, mock, trace } = await startRepl({ gateFinalDisplay: false })
    try {
      const toolPath = join(sandbox.project, 'multi-block-tool.txt')
      await writeFile(toolPath, 'MULTI_BLOCK_TOOL_RESULT')
      mock.enqueue({
        type: 'content_blocks',
        blocks: [
          { type: 'text', text: 'first_block\n' },
          ...(withTool ? [{ type: 'tool_use' as const, id: 'toolu_multi_block', name: 'Read', input: { file_path: toolPath } }] : []),
          { type: 'text', text: 'second_block\n' },
        ],
      })
      if (withTool) mock.enqueue({ type: 'text', text: 'TOOL_FOLLOW_UP\n' })
      mock.enqueue({ type: 'text', text: 'NEXT_RAW_REPLY\n' })

      session.write('multi-block display\r')
      await waitForDisplayTrace(trace, events =>
        events.some(event => !event.final && event.delta === 'second_block\n'),
      )
      await session.waitFor('SECOND_BLOCK', 5_000)
      await waitForDisplayTrace(trace, events => events.filter(event => event.final).length >= 1)
      if (withTool) {
        await session.waitFor('TOOL_FOLLOW_UP', 30_000)
        await waitForDisplayTrace(trace, events => events.filter(event => event.final).length >= 2)
      }

      session.write('next request after multi-block\r')
      await session.waitFor('NEXT_RAW_REPLY', 30_000)
      const expectedMessages = withTool ? 3 : 2
      const events = await waitForDisplayTrace(trace, items =>
        items.filter(item => item.final).length >= expectedMessages,
      )
      const redrawOffset = session.rawOutput().length
      session.write('\x0c')
      const completedOutput = await waitForOutputSince(session, redrawOffset, 'NEXT_RAW_REPLY', 5_000, true)

      const firstMessageId = events[0]!.message_id
      const firstMessage = events.filter(event => event.message_id === firstMessageId)
      expect(firstMessage.filter(event => event.final)).toHaveLength(1)
      expect(firstMessage.filter(event => !event.final && event.type !== 'final_return').map(event => event.delta))
        .toEqual(['first_block\n', 'second_block\n'])
      expect(firstMessage.find(event => event.final)?.delta).toBe('')
      expect(events.filter(event => event.final)).toHaveLength(expectedMessages)
      const messageIds = [...new Set(events.map(event => event.message_id))]
      for (const messageId of messageIds) {
        expect(events.filter(event => event.message_id === messageId && event.final)).toHaveLength(1)
      }
      const firstTurnId = firstMessage[0]!.turn_id
      expect(firstTurnId).toBeDefined()
      if (withTool) {
        const toolFollowUp = events.filter(event => event.message_id === messageIds[1])
        expect(toolFollowUp[0]!.turn_id).toBe(firstTurnId)
      }
      const nextPromptMessage = events.filter(event => event.message_id === messageIds.at(-1))
      expect(nextPromptMessage[0]!.turn_id).not.toBe(firstTurnId)

      const output = session.rawOutput()
      expect(output).not.toContain('first_block')
      expect(output).not.toContain('second_block')
      expectReplacementFrames(completedOutput, 'FIRST_BLOCK')
      expectReplacementFrames(completedOutput, 'SECOND_BLOCK')

      const nextRequest = mock.requests.find(request =>
        JSON.stringify(request.body?.messages ?? null).includes('next request after multi-block'),
      )
      expect(nextRequest).toBeDefined()
      const nextRequestBody = JSON.stringify(nextRequest!.body)
      expect(nextRequestBody).toContain('first_block')
      expect(nextRequestBody).toContain('second_block')
      expect(nextRequestBody).not.toContain('FIRST_BLOCK')
      expect(nextRequestBody).not.toContain('SECOND_BLOCK')
      const transcript = await readTranscript(sandbox.home)
      expect(transcript).toContain('first_block')
      expect(transcript).toContain('second_block')
      expect(transcript).not.toContain('FIRST_BLOCK')
      expect(transcript).not.toContain('SECOND_BLOCK')
    } finally {
      await session.kill().catch(() => {})
    }
  })

  test('released old final preserves the new streaming tool input and mode', { timeout: 90_000 }, async () => {
    const newToolInput = createResponseGate()
    const newContentBlockStop = createResponseGate()
    const { session, sandbox, mock, trace, debugFile, releaseFinal } = await startRepl({ gateFinalDisplay: true })
    const firstInput = `{"command":"echo WP2_OWNER_${'a'.repeat(120)}`
    const secondInput = `${'b'.repeat(140)}"}`
    try {
      mock.enqueue(
        { type: 'text', text: 'old_tool_barrier\n', textChunks: ['old_tool_barrier\n'] },
        {
          type: 'tool_batch',
          calls: [
            {
              id: 'toolu_cross_turn_stream', name: 'Bash',
              input: { command: `echo WP2_OWNER_${'a'.repeat(120)}${'b'.repeat(140)}` },
              inputJsonChunks: [firstInput, secondInput],
              inputJsonChunkGates: [undefined, newToolInput],
            },
            { id: 'toolu_force_stream_render', name: 'Bash', input: { command: 'echo WP2_RENDER_STREAM' } },
          ],
          contentBlockStopGate: newContentBlockStop,
          deferContentBlockStops: true,
        },
      )
      session.write('old gated tool barrier\r')
      await waitForDisplayTrace(trace, events =>
        events.some(event => !event.final && event.delta === 'old_tool_barrier\n'),
      )
      const oldEvents = await waitForDisplayTrace(trace, events => events.some(event => event.final))
      const oldMessageId = oldEvents.find(event => event.final)!.message_id

      session.write('\x1b')
      await waitForTranscriptText(sandbox.home, 'old_tool_barrier')
      const newTurnOutputOffset = session.rawOutput().length
      session.write('new streaming tool turn\r')
      await waitForOutputSince(session, newTurnOutputOffset, 'WP2_OWNER_', 30_000)

      await writeFile(releaseFinal, 'release')
      await waitForDisplayTrace(trace, events =>
        events.some(event => event.type === 'final_return' && event.message_id === oldMessageId),
      )
      await waitForMessageStopConsumed(debugFile, oldMessageId!)

      const oldConsumedOutputOffset = session.rawOutput().length
      await waitForOutputSince(session, oldConsumedOutputOffset, '\x1b[?2026l', 15_000, true)
      const continuedInputOffset = session.rawOutput().length
      newToolInput.release()
      await waitForOutputSince(session, continuedInputOffset, 'WP2_RENDER_STREAM')
      const redrawOffset = session.rawOutput().length
      session.write('\x0c')
      const redrawOutput = await waitForOutputSince(session, redrawOffset, 'WP2_OWNER_')
      expect(redrawOutput).toContain('WP2_RENDER_STREAM')

      session.write('\x1b')
      await waitForDebugText(debugFile, 'streamMode=tool-input')
    } finally {
      newToolInput.release()
      newContentBlockStop.release()
      await writeFile(releaseFinal, 'release').catch(() => {})
      await session.kill().catch(() => {})
    }
  })
})
