import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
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
  test('command ANSI last-line path and failed Remove preserve cwd for a real retry', async () => {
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

  test('one failed Create hook prevents session/config commit and git fallback without deleting the raw path', async () => {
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
    expect(JSON.stringify(m.requests.at(-1)?.body)).toContain('WorktreeCreate hook failed')
    expect(existsSync(worktree)).toBe(true)
    expect(existsSync(join(h.project, '.claude', 'worktrees'))).toBe(false)
    expect(await activeSessions(h)).toEqual([])
  }, 30_000)
})
