import { join } from 'path'
import { distMainPath } from '../../support/dist-fixture.ts'
import { spawnPty, type PtySession } from '../../support/pty-driver.ts'
import { MOCK_API_KEY } from '../../support/mock-anthropic.ts'
import type { Sandbox } from '../../support/sandbox.ts'

export type Form = 'dist' | 'source'

export interface PrintResult { out: string; err: string; code: number }

export interface Launcher {
  form: Form
  runPrint(
    args: string[],
    sandbox: Sandbox,
    mockUrl: string,
    onStdout?: (chunk: string) => void | Promise<void>,
    input?: string,
  ): Promise<PrintResult>
  spawnRepl(opts: { sandbox: Sandbox; mockUrl: string; cols?: number; rows?: number; extraArgs?: string[] }): Promise<PtySession>
  managedEnv(sandbox: Sandbox): Record<string, string> | null
}

export function skipLine(kind: string, id: string): string {
  return `SKIP [${kind}] ${id}`
}

const repoRoot = join(import.meta.dir, '..', '..', '..', '..')

async function sourceCliPath(): Promise<string> {
  return join(repoRoot, 'src', 'entrypoints', 'cli.tsx')
}

function baseChildEnv(sandbox: Sandbox, mockUrl: string, form: Form): Record<string, string> {
  const env: Record<string, string> = {
    ...sandbox.env,
    ANTHROPIC_API_KEY: sandbox.env.ANTHROPIC_API_KEY ?? MOCK_API_KEY,
    ANTHROPIC_BASE_URL: mockUrl,
  }
  if (form === 'source') {
    env.USER_TYPE = 'ant'
    env.CLAUDE_CODE_MANAGED_SETTINGS_PATH = sandbox.managedDir
  }
  return env
}

export function createFormLauncher(form: Form, entryOverride?: string): Launcher {
  return {
    form,
    async runPrint(args, sandbox, mockUrl, onStdout, input) {
      const entry = entryOverride ?? (form === 'dist' ? await distMainPath() : await sourceCliPath())
      const proc = Bun.spawn([process.execPath, entry, ...args], {
        cwd: sandbox.project,
        env: baseChildEnv(sandbox, mockUrl, form),
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (input !== undefined) await proc.stdin.write(input)
      await proc.stdin.end()
      const stdout = (async () => {
        let out = ''
        const decoder = new TextDecoder()
        const reader = proc.stdout.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const chunk = decoder.decode(value, { stream: true })
          out += chunk
          await onStdout?.(chunk)
        }
        return out + decoder.decode()
      })()
      const [out, err, code] = await Promise.all([
        stdout, new Response(proc.stderr).text(), proc.exited,
      ])
      return { out, err, code }
    },
    async spawnRepl(opts) {
      const entry = entryOverride ?? (form === 'dist' ? await distMainPath() : await sourceCliPath())
      return spawnPty({
        cmd: [process.execPath, entry, ...(opts.extraArgs ?? [])],
        cwd: opts.sandbox.project,
        cols: opts.cols,
        rows: opts.rows,
        env: { ...baseChildEnv(opts.sandbox, opts.mockUrl, form), CI: '' },
      })
    },
    managedEnv(sandbox) {
      if (form !== 'source') return null
      return { USER_TYPE: 'ant', CLAUDE_CODE_MANAGED_SETTINGS_PATH: sandbox.managedDir }
    },
  }
}
