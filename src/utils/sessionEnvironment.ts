import { mkdir, readdir, readFile, stat, writeFile } from 'fs/promises'
import { join } from 'path'
import { getSessionId } from '../bootstrap/state.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { errorMessage } from './errors.js'
import { getHookOwnerContext } from './hooks/hookOwnerContext.js'
import { getPlatform } from './platform.js'

type EnvFileMetadata = {
  path: string
  mtimeMs: number
  ctimeMs: number
  size: number
}
type SessionEnvSnapshot = {
  script: string | null
  files: EnvFileMetadata[]
}
let sessionEnvSnapshot: SessionEnvSnapshot | undefined
let sessionEnvGeneration = 0

const HOOK_ENV_PRIORITY: Record<string, number> = {
  setup: 0,
  sessionstart: 1,
  cwdchanged: 2,
  filechanged: 3,
}
const HOOK_ENV_REGEX =
  /^(setup|sessionstart|cwdchanged|filechanged)-hook-(\d+)\.sh$/

function sortHookEnvFiles(a: string, b: string): number {
  const aMatch = a.match(HOOK_ENV_REGEX)
  const bMatch = b.match(HOOK_ENV_REGEX)
  const aType = aMatch?.[1] || ''
  const bType = bMatch?.[1] || ''
  if (aType !== bType) {
    return (HOOK_ENV_PRIORITY[aType] ?? 99) - (HOOK_ENV_PRIORITY[bType] ?? 99)
  }
  const aIndex = parseInt(aMatch?.[2] || '0', 10)
  const bIndex = parseInt(bMatch?.[2] || '0', 10)
  return aIndex - bIndex
}

export async function getSessionEnvDirPath(): Promise<string> {
  const sessionEnvDir = join(
    getClaudeConfigHomeDir(),
    'session-env',
    getHookOwnerContext()?.sessionId ?? getSessionId(),
  )
  await mkdir(sessionEnvDir, { recursive: true })
  return sessionEnvDir
}

export async function getHookEnvFilePath(
  hookEvent: 'Setup' | 'SessionStart' | 'CwdChanged' | 'FileChanged',
  hookIndex: number,
): Promise<string> {
  const prefix = hookEvent.toLowerCase()
  return join(await getSessionEnvDirPath(), `${prefix}-hook-${hookIndex}.sh`)
}

export function invalidateSessionEnvCache(): void {
  logForDebugging('Invalidating session environment cache')
  sessionEnvGeneration++
  sessionEnvSnapshot = undefined
}

export async function clearCwdEnvFiles(): Promise<void> {
  try {
    const dir = await getSessionEnvDirPath()
    const files = await readdir(dir)
    await Promise.all(
      files
        .filter(
          file =>
            (file.startsWith('filechanged-hook-') ||
              file.startsWith('cwdchanged-hook-')) &&
            HOOK_ENV_REGEX.test(file),
        )
        .map(file => writeFile(join(dir, file), '')),
    )
  } catch (error: unknown) {
    logForDebugging(`Failed to clear cwd env files: ${errorMessage(error)}`)
  } finally {
    invalidateSessionEnvCache()
  }
}

async function metadataFor(path: string): Promise<EnvFileMetadata> {
  try {
    const info = await stat(path)
    return {
      path,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
    }
  } catch {
    return { path, mtimeMs: -1, ctimeMs: -1, size: -1 }
  }
}

function sameMetadata(
  left: EnvFileMetadata[],
  right: EnvFileMetadata[],
): boolean {
  return left.length === right.length && left.every((item, index) =>
    item.path === right[index]?.path &&
    item.mtimeMs === right[index]?.mtimeMs &&
    item.ctimeMs === right[index]?.ctimeMs &&
    item.size === right[index]?.size)
}

async function listSessionEnvironmentFiles(): Promise<{
  paths: string[]
  complete: boolean
}> {
  const paths: string[] = []
  if (process.env.CLAUDE_ENV_FILE) paths.push(process.env.CLAUDE_ENV_FILE)

  let dir: string
  try {
    dir = await getSessionEnvDirPath()
  } catch (error: unknown) {
    logForDebugging(
      `Failed to prepare session env directory: ${errorMessage(error)}`,
    )
    return { paths, complete: false }
  }

  try {
    const files = (await readdir(dir))
      .filter(file => HOOK_ENV_REGEX.test(file))
      .sort(sortHookEnvFiles)
    paths.push(...files.map(file => join(dir, file)))
    return { paths, complete: true }
  } catch (error: unknown) {
    logForDebugging(`Failed to list session env hooks: ${errorMessage(error)}`)
    return { paths, complete: false }
  }
}

async function readSessionEnvironmentFiles(
  paths: string[],
): Promise<{ script: string | null; complete: boolean }> {
  const scripts: string[] = []
  let complete = true
  for (const path of paths) {
    try {
      const content = (await readFile(path, 'utf8')).trim()
      if (content) {
        scripts.push(content)
        logForDebugging(`Loaded session env file: ${path}`)
      }
    } catch (error: unknown) {
      complete = false
      logForDebugging(
        `Failed to read session env file ${path}: ${errorMessage(error)}`,
      )
    }
  }
  return { script: scripts.length > 0 ? scripts.join('\n') : null, complete }
}

// Platform-independent so PowerShell can consume a parsed variable mapping.
// Failed reads are returned for this invocation but never cached, allowing a
// transient permission/I/O failure to recover without another metadata change.
async function getSessionEnvironmentSnapshot(): Promise<SessionEnvSnapshot> {
  const generation = sessionEnvGeneration
  const listing = await listSessionEnvironmentFiles()
  const files = await Promise.all(listing.paths.map(metadataFor))
  if (
    listing.complete &&
    sessionEnvSnapshot &&
    sameMetadata(sessionEnvSnapshot.files, files)
  ) {
    return sessionEnvSnapshot
  }

  const loaded = await readSessionEnvironmentFiles(listing.paths)
  const snapshot = { script: loaded.script, files }
  if (generation === sessionEnvGeneration) {
    sessionEnvSnapshot = listing.complete && loaded.complete
      ? snapshot
      : undefined
  }
  return snapshot
}

export function parseSessionEnvironmentScript(
  script: string,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [index, line] of script.split(/\r?\n/).entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = /^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed)
    if (!match) {
      logForDebugging(`Skipping unsupported session env line ${index + 1}`)
      continue
    }
    const key = match[1]!
    const value = match[2]!.trim()
    if (value === '' || /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
      result[key] = value
      continue
    }
    if (
      value.startsWith("'") &&
      value.endsWith("'") &&
      !value.slice(1, -1).includes("'") &&
      !value.includes('\0')
    ) {
      result[key] = value.slice(1, -1)
      continue
    }
    if (value.startsWith('"') && value.endsWith('"')) {
      const inner = value.slice(1, -1)
      // Upstream ASo: unescaped $, backticks, quotes, backslashes, and NUL are
      // rejected. A backslash can quote shell-significant characters literally.
      if (/^(?:[^"\\$`\0]|\\[^\0])*$/.test(inner)) {
        result[key] = inner.replace(/\\(["\\$`])/g, '$1')
        continue
      }
    }
    logForDebugging(`Skipping unsafe session env line ${index + 1}`)
  }
  return result
}

export async function getSessionEnvironmentVariables(): Promise<
  Record<string, string>
> {
  // Bypass the Bash-on-native-Windows guard in getSessionEnvironmentScript().
  const snapshot = await getSessionEnvironmentSnapshot()
  return parseSessionEnvironmentScript(snapshot.script ?? '')
}

export async function getSessionEnvironmentScript(): Promise<string | null> {
  if (getPlatform() === 'windows') {
    logForDebugging('Session environment script not supported on native Windows')
    return null
  }
  const snapshot = await getSessionEnvironmentSnapshot()
  return snapshot.script
}
