import { AsyncLocalStorage } from 'async_hooks'
import { randomUUID } from 'crypto'
import {
  copyFile,
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'fs/promises'
import { dirname, join } from 'path'
import { getSessionId } from '../bootstrap/state.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { errorMessage } from './errors.js'
import { getPlatform } from './platform.js'
import { getQueryScope, type SdkQueryScope } from './sdkQueryScope.js'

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

export type HookEnvOperation = {
  scope: SdkQueryScope
  replaceAll: boolean
  generation: number
  directory: string
  basePublished: string | undefined
  baseReleased: boolean
  settled: boolean
  isCurrent(): boolean
  run<T>(read: () => T | Promise<T>): Promise<T>
}

type HookEnvFinalization = {
  published: string | undefined
  owner: number
}

type HookEnvState = {
  owner: number
  generation: number
  published: string | undefined
  active: boolean
  retired: Set<string>
  readers: Map<string, number>
  operations: Set<HookEnvOperation>
  publication: Promise<void>
  finalization: HookEnvFinalization
}

const hookEnvStates = new WeakMap<SdkQueryScope, HookEnvState>()
const hookEnvFinalizer = new FinalizationRegistry<HookEnvFinalization>(state => {
  if (state.published) void removeOperationDirectory(state.published, state.owner)
  void sweepPendingRemovals(state.owner)
})
type PendingRemoval = {
  owner: number
  remaining: number
  timer: ReturnType<typeof setTimeout> | undefined
  active: Promise<boolean> | undefined
}

const pendingRemovals = new Map<string, PendingRemoval>()
const operationStorage = new AsyncLocalStorage<HookEnvOperation>()

function hookEnvState(scope: SdkQueryScope): HookEnvState {
  let current = hookEnvStates.get(scope)
  if (!current) {
    const finalization: HookEnvFinalization = { published: undefined, owner: scope.id }
    current = {
      owner: scope.id,
      generation: 0,
      published: undefined,
      active: true,
      retired: new Set(),
      readers: new Map(),
      operations: new Set(),
      publication: Promise.resolve(),
      finalization,
    }
    hookEnvFinalizer.register(scope, finalization)
    hookEnvStates.set(scope, current)
  }
  return current
}

function operationDirectory(scope: SdkQueryScope): string {
  return join(
    getClaudeConfigHomeDir(),
    'session-env',
    getSessionId(),
    '.operations',
    `${scope.id}-${randomUUID()}`,
  )
}

function removeOperationDirectory(path: string, owner: number): Promise<boolean> {
  const existing = pendingRemovals.get(path)
  if (existing?.active) return existing.active
  if (existing?.timer) return Promise.resolve(false)
  const pending: PendingRemoval = existing ?? {
    owner, remaining: 3, timer: undefined, active: undefined,
  }
  pendingRemovals.set(path, pending)
  const active = (async () => {
    try {
      await rm(path, { recursive: true, force: true })
      if (pendingRemovals.get(path) === pending) pendingRemovals.delete(path)
      return true
    } catch (error: unknown) {
      logForDebugging(`Failed to remove hook env staging ${path}: ${errorMessage(error)}`)
      if (pending.remaining === 0) return false
      pending.remaining--
      pending.timer = setTimeout(() => {
        pending.timer = undefined
        void removeOperationDirectory(path, owner)
      }, 25 * (3 - pending.remaining))
      pending.timer.unref()
      return false
    } finally {
      pending.active = undefined
    }
  })()
  pending.active = active
  return active
}

async function sweepPendingRemovals(owner: number): Promise<string[]> {
  const entries = [...pendingRemovals]
    .filter(([, pending]) => pending.owner === owner)
  for (const [, pending] of entries) {
    if (pending.timer) clearTimeout(pending.timer)
    pending.timer = undefined
  }
  // A discard may still be in its first rm, or an active retry may schedule
  // its next timer while we await. Finish that work before the immediate sweep.
  await Promise.all(entries.map(([, pending]) => pending.active))
  const paths: string[] = []
  for (const [path, pending] of entries) {
    if (pendingRemovals.get(path) !== pending) continue
    if (pending.timer) clearTimeout(pending.timer)
    pending.timer = undefined
    paths.push(path)
  }
  const removed = await Promise.all(paths.map(path => removeOperationDirectory(path, owner)))
  return paths.filter((path, index) => !removed[index] && pendingRemovals.has(path))
}

async function cleanupRetiredPublished(current: HookEnvState): Promise<void> {
  const removable = [...current.retired].filter(path => !current.readers.has(path))
  const removed = await Promise.all(removable.map(path => removeOperationDirectory(path, current.owner)))
  for (const [index, path] of removable.entries()) {
    if (removed[index]) current.retired.delete(path)
  }
}

async function releasePublishedReader(
  scope: SdkQueryScope,
  path: string,
): Promise<void> {
  const current = hookEnvStates.get(scope)
  if (!current) return
  const count = current.readers.get(path) ?? 0
  if (count <= 1) current.readers.delete(path)
  else current.readers.set(path, count - 1)
  await cleanupRetiredPublished(current)
}

export function beginHookEnvOperation(
  scope: SdkQueryScope,
  { replaceAll }: { replaceAll: boolean },
): HookEnvOperation {
  const current = hookEnvState(scope)
  void sweepPendingRemovals(current.owner)
  const generation = ++current.generation
  if (replaceAll) {
    current.active = false
    invalidateSessionEnvCache()
  }
  const basePublished = current.published
  if (basePublished) {
    current.readers.set(basePublished, (current.readers.get(basePublished) ?? 0) + 1)
  }
  const operation: HookEnvOperation = {
    scope,
    replaceAll,
    generation,
    directory: operationDirectory(scope),
    basePublished,
    baseReleased: false,
    settled: false,
    isCurrent: () =>
      hookEnvStates.get(scope) === current && current.generation === generation,
    run: async read => operationStorage.run(operation, read),
  }
  current.operations.add(operation)
  return operation
}

async function releaseOperationBase(operation: HookEnvOperation): Promise<void> {
  if (!operation.basePublished || operation.baseReleased) return
  operation.baseReleased = true
  await releasePublishedReader(operation.scope, operation.basePublished)
}

async function mergePublishedFiles(
  source: string,
  destination: string,
): Promise<void> {
  const existing = new Set(await readdir(destination))
  let files: string[]
  try {
    files = (await readdir(source)).filter(file => HOOK_ENV_REGEX.test(file))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  await Promise.all(files.filter(file => !existing.has(file)).map(file =>
    copyFile(join(source, file), join(destination, file)),
  ))
}

export function publishHookEnvOperation(
  operation: HookEnvOperation,
): Promise<boolean> {
  const current = hookEnvState(operation.scope)
  const publication = current.publication.then(async () => {
    if (
      operation.settled ||
      current.generation !== operation.generation ||
      hookEnvStates.get(operation.scope) !== current
    ) {
      await discardHookEnvOperation(operation)
      return false
    }

    const published = join(
      getClaudeConfigHomeDir(),
      'session-env',
      getSessionId(),
      `.published-${randomUUID()}`,
    )
    try {
      await mkdir(operation.directory, { recursive: true })
      if (!operation.replaceAll && operation.basePublished) {
        await mergePublishedFiles(operation.basePublished, operation.directory)
      }
      await mkdir(dirname(published), { recursive: true })
      // Copy to fresh inodes before publishing. A detached hook descendant can
      // retain staging descriptors after its main stdio closes; later writes
      // must affect only the invalidated staging inode, never this snapshot.
      await cp(operation.directory, published, { recursive: true })

      if (
        current.generation !== operation.generation ||
        hookEnvStates.get(operation.scope) !== current
      ) {
        operation.settled = true
        current.operations.delete(operation)
        await removeOperationDirectory(published, current.owner)
        await removeOperationDirectory(operation.directory, current.owner)
        await releaseOperationBase(operation)
        return false
      }

      if (operation.basePublished) current.retired.add(operation.basePublished)
      current.published = published
      current.finalization.published = published
      current.active = true
      operation.settled = true
      current.operations.delete(operation)
      invalidateSessionEnvCache()
      await releaseOperationBase(operation)
      await cleanupRetiredPublished(current)
      await removeOperationDirectory(operation.directory, current.owner)
      return true
    } catch (error) {
      await removeOperationDirectory(published, current.owner)
      if (
        current.generation === operation.generation &&
        hookEnvStates.get(operation.scope) === current
      ) {
        current.active = true
        invalidateSessionEnvCache()
      }
      throw error
    }
  })
  current.publication = publication.then(() => undefined, () => undefined)
  return publication
}

export async function discardHookEnvOperation(
  operation: HookEnvOperation,
): Promise<void> {
  if (operation.settled) return
  operation.settled = true
  hookEnvStates.get(operation.scope)?.operations.delete(operation)
  await releaseOperationBase(operation)
  await removeOperationDirectory(operation.directory, operation.scope.id)
}

export async function disposeHookEnvOperations(
  scope: SdkQueryScope,
): Promise<void> {
  const current = hookEnvStates.get(scope)
  if (!current) {
    const failed = await sweepPendingRemovals(scope.id)
    if (failed.length > 0) {
      throw new Error(`Failed to remove hook env staging: ${failed.join(', ')}`)
    }
    return
  }
  current.generation++
  current.active = true
  invalidateSessionEnvCache()
  const operations = [...current.operations]
  for (const operation of operations) operation.settled = true
  current.operations.clear()
  const cleanup = current.publication.then(async () => {
    await Promise.all(operations.map(operation => removeOperationDirectory(operation.directory, current.owner)))
    await Promise.all(operations.map(releaseOperationBase))
    await cleanupRetiredPublished(current)
    const failed = await sweepPendingRemovals(current.owner)
    if (failed.length > 0) {
      throw new Error(`Failed to remove hook env staging: ${failed.join(', ')}`)
    }
  })
  current.publication = cleanup.then(() => undefined, () => undefined)
  await cleanup
}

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
    getSessionId(),
  )
  await mkdir(sessionEnvDir, { recursive: true })
  return sessionEnvDir
}

export async function getHookEnvFilePath(
  hookEvent: 'Setup' | 'SessionStart' | 'CwdChanged' | 'FileChanged',
  hookIndex: number,
): Promise<string> {
  const prefix = hookEvent.toLowerCase()
  const operation = operationStorage.getStore()
  if (operation && (hookEvent === 'CwdChanged' || hookEvent === 'FileChanged')) {
    await mkdir(operation.directory, { recursive: true })
    return join(operation.directory, `${prefix}-hook-${hookIndex}.sh`)
  }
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

async function listSessionEnvironmentFiles(
  published: string | undefined,
): Promise<{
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
    if (published) {
      const publishedFiles = (await readdir(published))
        .filter(file => HOOK_ENV_REGEX.test(file))
        .sort(sortHookEnvFiles)
      paths.push(...publishedFiles.map(file => join(published, file)))
    }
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
  const scope = getQueryScope()
  const state = hookEnvStates.get(scope)
  const published = state?.active ? state.published : undefined
  if (state && published) {
    state.readers.set(published, (state.readers.get(published) ?? 0) + 1)
  }
  try {
    const generation = sessionEnvGeneration
    const listing = await listSessionEnvironmentFiles(published)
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
  } finally {
    if (published) await releasePublishedReader(scope, published)
  }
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
