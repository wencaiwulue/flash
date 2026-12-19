import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Options } from '../../../src/entrypoints/sdk/runtimeTypes.ts'
import type { SDKMessage, SDKResultSuccess } from '../../../src/entrypoints/sdk/coreTypes.ts'
import { createSdkHarness, type SdkHarness, withDeadline } from '../support/sdk.ts'
import { createResponseGate } from '../support/mock-anthropic.ts'

let harness: SdkHarness | undefined
afterEach(async () => { await harness?.cleanup(); harness = undefined })
function base(h: SdkHarness): Options {
  return {
    ...h.baseOptions, env: {
      ...h.baseOptions.env,
      CLAUDE_CODE_MAX_RETRIES: '0',
      TEST_ENABLE_SESSION_PERSISTENCE: '1',
    },
    tools: [], includeHookEvents: true,
  }
}
function requests(h: SdkHarness) {
  return h.mock.requests.filter(request => request.path === '/v1/messages')
}
function lastUser(request: { body: Record<string, unknown> | null }): string {
  const messages = request.body?.messages as Array<{ content: unknown }>
  return JSON.stringify(messages.at(-1)?.content)
}
function success(messages: SDKMessage[]): SDKResultSuccess {
  const result = messages.findLast(message => message.type === 'result')
  if (!result || result.type !== 'result' || result.subtype !== 'success') throw new Error('No success result')
  return result
}

describe('WP2-B dist SDK lifecycle', () => {
  test('initial→explicit two turns and A/B owner values stay isolated', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.setRouter(request => {
      const body = JSON.stringify(request.body)
      const label = body.includes('EXPLICIT_A') || body.includes('INITIAL_A') ? 'A' : 'B'
      const initial = body.includes(`INITIAL_${label}`) && !body.includes(`EXPLICIT_${label}`)
      return { type: 'text', text: `${label}_${initial ? 'INITIAL' : 'EXPLICIT'}_RESPONSE` }
    })
    const inputs: Record<string, unknown>[] = []
    const make = (label: 'A'|'B') => h.track(h.sdk.query({
      prompt: `EXPLICIT_${label}`,
      options: {
        ...base(h), persistSession: false,
        hooks: {
          SessionStart: [{
            hooks: [async input => {
              inputs.push(input as unknown as Record<string, unknown>)
              return {
                hookSpecificOutput: {
                  hookEventName: 'SessionStart', initialUserMessage: `INITIAL_${label}`,
                  additionalContext: `CONTEXT_${label}`, sessionTitle: `TITLE_${label}`,
                  reloadSkills: true, watchPaths: [h.sandbox.project, 'relative-is-invalid'],
                },
              }
            }],
          }],
        },
      },
    }))
    const [a, b] = await Promise.all([h.collect(make('A')), h.collect(make('B'))])
    expect(a.error).toBeUndefined()
    expect(b.error).toBeUndefined()
    expect(success(a.messages).result).toBe('A_EXPLICIT_RESPONSE')
    expect(success(b.messages).result).toBe('B_EXPLICIT_RESPONSE')
    expect(requests(h)).toHaveLength(4)
    const aRequests = requests(h).filter(request => JSON.stringify(request.body).includes('_A'))
    const bRequests = requests(h).filter(request => JSON.stringify(request.body).includes('_B'))
    expect(aRequests.map(lastUser)).toEqual([
      expect.stringContaining('INITIAL_A'), expect.stringContaining('EXPLICIT_A'),
    ])
    expect(bRequests.map(lastUser)).toEqual([
      expect.stringContaining('INITIAL_B'), expect.stringContaining('EXPLICIT_B'),
    ])
    expect(JSON.stringify(aRequests[0]!.body)).toContain('CONTEXT_A')
    expect(JSON.stringify(aRequests[0]!.body)).not.toContain('CONTEXT_B')
    expect(JSON.stringify(inputs)).toContain('"source":"startup"')
  }, 30_000)

  test('reloadSkills is consumed before supportedCommands and tools are built', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue({ type: 'text', text: 'RELOAD_DONE' })
    const query = h.track(h.sdk.query({
      prompt: 'RELOAD', options: {
        ...base(h), persistSession: false,
        hooks: { SessionStart: [{ hooks: [async () => {
          const directory = join(h.sandbox.project, '.claude', 'skills', 'reloaded-skill')
          await mkdir(directory, { recursive: true })
          await writeFile(join(directory, 'SKILL.md'), '---\nname: reloaded-skill\ndescription: Reload evidence\n---\nReload body\n')
          return { hookSpecificOutput: {
            hookEventName: 'SessionStart', reloadSkills: true,
            sessionTitle: 'RELOAD_TITLE', watchPaths: [h.sandbox.project],
          } }
        }] }] },
      },
    }))
    await query.next()
    const commands = await query.supportedCommands()
    expect(commands.map(command => command.name)).toContain('reloaded-skill')
    await query.return(undefined)
  }, 30_000)

  test('late initial is a later independent turn and never duplicates explicit', async () => {
    harness = await createSdkHarness({
      projectSettings: {
        hooks: {
          SessionStart: [{
            hooks: [{
              type: 'command',
              command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":10000}\\n'; while [ ! -f late-release ]; do sleep 0.02; done; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","initialUserMessage":"LATE_INITIAL"}}\\n'`,
            }],
          }],
        },
      },
    })
    const h = harness
    const gate = createResponseGate()
    h.mock.setRouter(request => lastUser(request).includes('LATE_INITIAL')
      ? { type: 'text', text: 'LATE_RESPONSE' }
      : { type: 'text', text: 'EXPLICIT_RESPONSE', gate })
    const query = h.track(h.sdk.query({ prompt: 'EXPLICIT_ONLY_ONCE', options: { ...base(h), persistSession: false } }))
    const pending = h.collect(query, 20_000)
    await h.waitFor(() => requests(h).length === 1, 5_000)
    gate.release()
    await Bun.sleep(100)
    await writeFile(join(h.sandbox.project, 'late-release'), 'release')
    await h.waitFor(() => requests(h).length === 2, 8_000)
    const result = await pending
    expect(result.error).toBeUndefined()
    expect(requests(h).map(lastUser)).toEqual([
      expect.stringContaining('EXPLICIT_ONLY_ONCE'), expect.stringContaining('LATE_INITIAL'),
    ])
    expect(success(result.messages).result).toBe('LATE_RESPONSE')
  }, 30_000)

  test('prompt slash command leaves immediate late initial for one independent turn', async () => {
    harness = await createSdkHarness({
      projectSettings: {
        hooks: {
          SessionStart: [{
            hooks: [{
              type: 'command',
              command: `cat >/dev/null; printf '{"async":true,"asyncTimeout":10000}\\n'; printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","initialUserMessage":"SDK_SLASH_LATE_INITIAL"}}\\n'`,
            }],
          }],
        },
      },
    })
    const h = harness
    await mkdir(join(h.sandbox.project, '.claude', 'skills', 'late-slash'), { recursive: true })
    await writeFile(
      join(h.sandbox.project, '.claude', 'skills', 'late-slash', 'SKILL.md'),
      '---\nname: late-slash\ndescription: Late slash lifecycle regression\n---\nSDK_EXPANDED_EXPLICIT $ARGUMENTS',
    )
    h.mock.setRouter(request => lastUser(request).includes('SDK_SLASH_LATE_INITIAL')
      ? { type: 'text', text: 'SDK_SLASH_LATE_RESPONSE' }
      : { type: 'text', text: 'SDK_SLASH_EXPLICIT_RESPONSE' })
    const query = h.track(h.sdk.query({
      prompt: '/late-slash SDK_EXPLICIT_ONLY_ONCE',
      options: { ...base(h), persistSession: false },
    }))
    const result = await h.collect(query, 20_000)
    expect(result.error).toBeUndefined()
    expect(requests(h)).toHaveLength(2)
    expect(JSON.stringify(requests(h)[0]?.body)).toContain('SDK_EXPANDED_EXPLICIT SDK_EXPLICIT_ONLY_ONCE')
    expect(lastUser(requests(h)[1]!)).toContain('SDK_SLASH_LATE_INITIAL')
    expect(lastUser(requests(h)[1]!)).not.toContain('SDK_EXPLICIT_ONLY_ONCE')
    expect(success(result.messages).result).toBe('SDK_SLASH_LATE_RESPONSE')
  }, 30_000)

  test.each(['normal', 'return', 'close', 'abort'] as const)('SessionEnd %s fires once across cleanup retry', async mode => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue({ type: 'text', text: `DONE_${mode}` })
    let starts = 0
    let ends = 0
    const abortController = new AbortController()
    const query = h.track(h.sdk.query({
      prompt: `PROMPT_${mode}`,
      options: {
        ...base(h), abortController, persistSession: false,
        hooks: {
          SessionStart: [{ hooks: [async () => { starts++; return {} }] }],
          SessionEnd: [{ hooks: [async () => { ends++; return {} }] }],
        },
      },
    }))
    if (mode === 'normal') await h.collect(query)
    else if (mode === 'return') { await query.next(); await query.return(undefined) }
    else if (mode === 'close') { await query.next(); await query.close('test-close') }
    else { await query.next(); abortController.abort('test-abort'); await query.return(undefined).catch(() => {}) }
    await query.return(undefined).catch(() => {})
    expect(starts).toBe(1)
    expect(ends).toBe(1)
  }, 30_000)

  test('non-cooperative SessionEnd callback has a bounded close and fires once', async () => {
    harness = await createSdkHarness({}, { isolateDist: true })
    const h = harness
    h.mock.enqueue({ type: 'text', text: 'NON_COOPERATIVE_DONE' })
    let endStarted = 0
    const query = h.sdk.query({
      prompt: 'NON_COOPERATIVE_CLOSE',
      options: {
        ...base(h), persistSession: false,
        env: { ...base(h).env, CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: '40' },
        hooks: {
          SessionEnd: [{ hooks: [async () => {
            endStarted++
            await new Promise(() => {})
            return {}
          }] }],
        },
      },
    })
    await withDeadline(query.next(), 'initial SDK message before non-cooperative close', 5_000)
    const started = Date.now()
    await withDeadline(query.close('non-cooperative-close'), 'non-cooperative SessionEnd close', 500)
    expect(Date.now() - started).toBeLessThan(500)
    await withDeadline(query.return(undefined), 'return after bounded close', 500)
    await withDeadline(query.close('non-cooperative-close-retry'), 'close retry', 500)
    expect(endStarted).toBe(1)
  }, 10_000)

  test('closing A runs only A SessionEnd while B remains armed', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'text', text: 'OWNER_A' },
      { type: 'text', text: 'OWNER_B' },
    )
    const ends = { A: 0, B: 0 }
    const make = (label: 'A'|'B') => h.track(h.sdk.query({
      prompt: `OWNER_${label}`, options: {
        ...base(h), persistSession: false,
        hooks: {
          SessionStart: [{ hooks: [async () => ({ hookSpecificOutput: {
            hookEventName: 'SessionStart', initialUserMessage: `INITIAL_${label}`,
          } })] }],
          SessionEnd: [{ hooks: [async () => { ends[label]++; return {} }] }],
        },
      },
    }))
    const a = make('A')
    const b = make('B')
    await Promise.all([a.next(), b.next()])
    await a.close('close-A')
    expect(ends).toEqual({ A: 1, B: 0 })
    await b.close('close-B')
    expect(ends).toEqual({ A: 1, B: 1 })
  }, 30_000)

  test('initialization before/after start and interrupt have distinct end semantics', async () => {
    harness = await createSdkHarness()
    const h = harness
    let ends = 0
    const hooks = { SessionEnd: [{ hooks: [async () => { ends++; return {} }] }] } as Options['hooks']
    const before = h.sdk.query({
      prompt: 'NO_START', options: { ...base(h), resume: randomUUID(), hooks, persistSession: false },
    })
    expect((await h.collect(before)).error).toBeInstanceOf(Error)
    expect(ends).toBe(0)
    const after = h.track(h.sdk.query({
      prompt: 'AFTER_START', options: {
        ...base(h), hooks, persistSession: false,
        thinkingConfig: { type: 'enabled' } as Options['thinkingConfig'],
      },
    }))
    expect((await h.collect(after)).error).toBeInstanceOf(Error)
    expect(ends).toBe(1)
    const gate = createResponseGate()
    h.mock.enqueue({ type: 'text', text: 'INTERRUPTED', gate })
    const interrupted = h.track(h.sdk.query({ prompt: 'INTERRUPT', options: { ...base(h), hooks, persistSession: false } }))
    const pending = h.collect(interrupted)
    await h.waitFor(() => requests(h).length === 1)
    await interrupted.interrupt()
    expect(ends).toBe(1)
    gate.release()
    await pending
    await interrupted.close('finish')
    expect(ends).toBe(2)
  }, 30_000)

  test('resume and fork derive source and all four cache fields from transcript', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'text', text: 'SEED_ORIGINAL' },
      { type: 'text', text: 'RESUME_DONE' },
      { type: 'text', text: 'FORK_DONE' },
    )
    const seed = h.track(h.sdk.query({ prompt: 'SEED', options: { ...base(h), persistSession: true } }))
    const seeded = await h.collect(seed)
    expect(seeded.error).toBeUndefined()
    const sessionId = success(seeded.messages).session_id
    const inputs: Record<string, unknown>[] = []
    const hooks: Options['hooks'] = { SessionStart: [{ hooks: [async input => {
      inputs.push(input as unknown as Record<string, unknown>)
      return {}
    }] }] }
    const resumed = h.track(h.sdk.query({
      prompt: 'RESUME', options: { ...base(h), persistSession: true, resume: sessionId, hooks },
    }))
    expect((await h.collect(resumed)).error).toBeUndefined()
    const forked = h.track(h.sdk.query({
      prompt: 'FORK', options: { ...base(h), persistSession: true, resume: sessionId, forkSession: true, hooks },
    }))
    expect((await h.collect(forked)).error).toBeUndefined()
    expect(inputs.map(input => input.source)).toEqual(['resume', 'fork'])
    for (const input of inputs) {
      expect(input.seconds_since_last_response).toEqual(expect.any(Number))
      expect(input.context_tokens).toEqual(expect.any(Number))
      expect(input.prompt_cache_likely_expired).toEqual(expect.any(Boolean))
      expect(input.estimated_cache_write_usd).toEqual(expect.any(Number))
    }
  }, 30_000)

  test('assistant/result are replaced while transcript and next model request retain original', async () => {
    harness = await createSdkHarness()
    const h = harness
    h.mock.enqueue(
      { type: 'text', text: 'ORIGINAL_FIRST', textChunks: ['ORIGINAL_', 'FIRST'] },
      { type: 'text', text: 'ORIGINAL_SECOND' },
    )
    let stops = 0
    const query = h.track(h.sdk.query({
      prompt: 'DISPLAY_BOUNDARY',
      options: {
        ...base(h), persistSession: true,
        hooks: {
          MessageDisplay: [{ hooks: [async () => ({
            hookSpecificOutput: { hookEventName: 'MessageDisplay', displayContent: 'DISPLAY_REPLACED' },
          })] }],
          Stop: [{ hooks: [async () => {
            stops++
            return stops === 1 ? { decision: 'block', reason: 'NEXT_TURN' } : {}
          }] }],
        },
      },
    }))
    const result = await h.collect(query)
    expect(result.error).toBeUndefined()
    const assistants = result.messages.filter(message => message.type === 'assistant')
    expect(JSON.stringify(assistants)).toContain('DISPLAY_REPLACED')
    expect(JSON.stringify(assistants)).not.toContain('ORIGINAL_FIRST')
    expect(success(result.messages).result).toBe('DISPLAY_REPLACED')
    expect(requests(h)).toHaveLength(2)
    expect(JSON.stringify(requests(h)[1]!.body)).toContain('ORIGINAL_FIRST')
    expect(JSON.stringify(requests(h)[1]!.body)).not.toContain('DISPLAY_REPLACED')
    const transcripts = new Bun.Glob('**/*.jsonl').scan({ cwd: h.sandbox.home, onlyFiles: true, dot: true })
    let transcript = ''
    for await (const path of transcripts) transcript += await Bun.file(join(h.sandbox.home, path)).text()
    expect(transcript).toContain('ORIGINAL_FIRST')
    expect(transcript).not.toContain('DISPLAY_REPLACED')
  }, 30_000)
})
