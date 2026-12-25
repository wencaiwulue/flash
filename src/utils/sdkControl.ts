import { collectContextData } from '../commands/context/context-noninteractive.js'
import type { AppState } from '../state/AppStateStore.js'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  getAdditionalDirectoriesForClaudeMd,
  setAdditionalDirectoriesForClaudeMd,
  setMainLoopModelOverride,
} from '../bootstrap/state.js'
import { getMainLoopModel, parseUserSpecifiedModel } from './model/model.js'
import { stopTask } from '../tasks/stopTask.js'
import {
  getSdkFlagSettingsInline,
  getSettingsWithSources,
  setSdkFlagSettingsInline,
} from './settings/settings.js'
import { settingsChangeDetector } from './settings/changeDetector.js'
import { modelSupportsEffort, resolveAppliedEffort } from './effort.js'
import { notifySessionMetadataChanged } from './sessionState.js'
import { refreshActivePlugins } from './plugins/refresh.js'
import { loadAllPluginsCacheOnly } from './plugins/pluginLoader.js'
import { parseAgentsFromJson } from '../tools/AgentTool/loadAgentsDir.js'
import type { McpServerStatus } from '../entrypoints/sdk/coreTypes.js'
import type { SDKControlReloadPluginsResponse } from '../entrypoints/sdk/controlTypes.js'
import type { getCommands } from '../commands.js'
import { getPolicyHelperStatusDiagnostics } from './settings/policyHelperRuntime.js'
import { logForDebugging } from './debug.js'

type SdkAppStateContext = {
  getAppState: () => AppState
  setAppState: (f: (prev: AppState) => AppState) => void
}

function isStrictChild(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function validateRepoRootSpelling(directory: string): void {
  if (
    directory.length === 0 ||
    directory !== directory.trim() ||
    /[\0\r\n\\]/.test(directory) ||
    directory.startsWith('//') ||
    /^[A-Za-z]:/.test(directory)
  ) {
    throw new Error('Invalid repository root directory spelling')
  }
}

export type SdkRepoRootRegistrationState = {
  cwd: string
  launchRoots: Promise<{ requested: string[]; canonical: string[] }>
  registeredCanonicalRoots: Map<string, string>
  tail: Promise<void>
}

async function canonicalizeLaunchRoot(directory: string): Promise<string> {
  try {
    return await realpath(directory)
  } catch {
    // Canonicalize the nearest existing ancestor too: on macOS /tmp and /var
    // are symlinks, and lexical fallback would miss a later ancestor request.
    const parent = dirname(directory)
    if (parent === directory) return directory
    return join(await canonicalizeLaunchRoot(parent), basename(directory))
  }
}

export function createSdkRepoRootRegistrationState(
  cwd: string,
  additionalDirectories: string[],
): SdkRepoRootRegistrationState {
  const launchCwd = resolve(cwd)
  const requested = [
    launchCwd,
    ...additionalDirectories.map(directory => resolve(launchCwd, directory)),
  ]
  return {
    cwd: launchCwd,
    launchRoots: Promise.all(requested.map(canonicalizeLaunchRoot)).then(
      canonical => ({ requested, canonical }),
    ),
    registeredCanonicalRoots: new Map(),
    tail: Promise.resolve(),
  }
}

type RegisterSdkRepoRootOptions = SdkAppStateContext & {
  directory: string
  cwd: string
  launchAdditionalDirectories: string[]
  registrationState: SdkRepoRootRegistrationState
  applyDirectories: (resolved: string) => Promise<void>
  refreshSandbox: () => void
  runDirectoryAdded: (resolved: string) => Promise<void>
  reloadClaudeMd?: (resolved: string) => void | Promise<void>
  reloadPlugins?: () => void | Promise<void>
  reloadSkills?: () => void | Promise<void>
  signal: AbortSignal
}

async function registerSdkRepoRootLocked(
  options: RegisterSdkRepoRootOptions,
): Promise<{ directory: string }> {
  validateRepoRootSpelling(options.directory)
  options.signal.throwIfAborted()

  const { registrationState } = options
  const candidate = await realpath(resolve(registrationState.cwd, options.directory))
  if (!(await stat(candidate)).isDirectory()) {
    throw new Error(`Repository root is not a directory: ${candidate}`)
  }
  const { requested, canonical: launchRoots } =
    await registrationState.launchRoots
  if (!launchRoots.some(root => isStrictChild(root, candidate))) {
    throw new Error('Repository root must be a strict child of the launch working directories')
  }
  if (launchRoots.some(root => isStrictChild(candidate, root))) {
    throw new Error(`Repository root overlaps a launch working directory: ${candidate}`)
  }

  const launchRootSet = new Set([...requested, ...launchRoots])
  for (const registered of options.getAppState().toolPermissionContext
    .additionalWorkingDirectories.keys()) {
    if (launchRootSet.has(registered)) continue
    let existing = registrationState.registeredCanonicalRoots.get(registered)
    if (existing === undefined) {
      try {
        existing = await realpath(registered)
      } catch {
        throw new Error(`Registered repository root cannot be resolved: ${registered}`)
      }
    }
    if (existing === candidate) {
      throw new Error(`Repository root is already registered: ${candidate}`)
    }
    if (isStrictChild(existing, candidate) || isStrictChild(candidate, existing)) {
      throw new Error(`Repository root overlaps an existing registration: ${candidate}`)
    }
  }

  options.signal.throwIfAborted()
  const previousPermissionContext =
    options.getAppState().toolPermissionContext
  const previousAdditionalDirectories = getAdditionalDirectoriesForClaudeMd()
  await options.applyDirectories(candidate)
  const additionalDirectories = getAdditionalDirectoriesForClaudeMd()
  if (!additionalDirectories.includes(candidate)) {
    setAdditionalDirectoriesForClaudeMd([...additionalDirectories, candidate])
  }
  try {
    options.refreshSandbox()
  } catch (error) {
    options.setAppState(prev => ({
      ...prev,
      toolPermissionContext: previousPermissionContext,
    }))
    setAdditionalDirectoriesForClaudeMd(previousAdditionalDirectories)
    try {
      options.refreshSandbox()
    } catch (rollbackError) {
      logForDebugging(
        `Directory registration sandbox rollback failed: ${String(rollbackError)}`,
      )
    }
    throw error
  }
  registrationState.registeredCanonicalRoots.set(candidate, candidate)

  // Registration is committed. DirectoryAdded is observational and can neither
  // delay nor roll it back; SDK surfaces receive failures through debug only.
  try {
    const pending = options.runDirectoryAdded(candidate)
    void pending.catch(error => {
      logForDebugging(`DirectoryAdded hook failed: ${String(error)}`)
    })
  } catch (error) {
    logForDebugging(`DirectoryAdded hook failed: ${String(error)}`)
  }

  await options.reloadClaudeMd?.(candidate)
  await options.reloadPlugins?.()
  await options.reloadSkills?.()
  return { directory: candidate }
}

export async function registerSdkRepoRoot(
  options: RegisterSdkRepoRootOptions,
): Promise<{ directory: string }> {
  const { registrationState } = options
  const result = registrationState.tail.then(() =>
    registerSdkRepoRootLocked(options),
  )
  registrationState.tail = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

export async function getSdkContextUsage(
  context: SdkAppStateContext & {
    messages: Parameters<typeof collectContextData>[0]['messages']
    tools: Parameters<typeof collectContextData>[0]['options']['tools']
    systemPrompt?: string
    appendSystemPrompt?: string
  },
) {
  const appState = context.getAppState()
  return collectContextData({
    messages: context.messages,
    getAppState: context.getAppState,
    options: {
      mainLoopModel: getMainLoopModel(),
      tools: context.tools,
      agentDefinitions: appState.agentDefinitions,
      customSystemPrompt: context.systemPrompt,
      appendSystemPrompt: context.appendSystemPrompt,
    },
  })
}

export function applySdkFlagSettings(
  settings: Record<string, unknown>,
  notify = true,
): void {
  const previousModel = getMainLoopModel()
  const merged = { ...(getSdkFlagSettingsInline() ?? {}), ...settings }
  for (const key of Object.keys(merged)) {
    if (merged[key] === null) delete merged[key]
  }
  setSdkFlagSettingsInline(merged)
  if (notify) settingsChangeDetector.notifyChange('flagSettings')

  if ('model' in settings) {
    setMainLoopModelOverride(
      settings.model == null ? undefined : String(settings.model),
    )
  }
  const nextModel = getMainLoopModel()
  if (nextModel !== previousModel) {
    notifySessionMetadataChanged({ model: nextModel })
  }
}

export function getSdkSettings(
  appState: AppState,
): Omit<ReturnType<typeof getSettingsWithSources>, 'sources'> & {
  sources: Array<
    ReturnType<typeof getSettingsWithSources>['sources'][number] & {
      policyHelper?: ReturnType<typeof getPolicyHelperStatusDiagnostics>
    }
  >
  applied: { model: string; effort: string | null }
} {
  const fresh = getSettingsWithSources()
  const policyHelper = getPolicyHelperStatusDiagnostics()
  const hasPolicyHelperDiagnostics =
    policyHelper.state !== 'none' ||
    policyHelper.applied !== 'none' ||
    policyHelper.entry !== undefined ||
    policyHelper.warnings.length > 0
  const sources = fresh.sources.map(source =>
    source.source === 'policySettings' && hasPolicyHelperDiagnostics
      ? { ...source, policyHelper }
      : source,
  )
  if (
    hasPolicyHelperDiagnostics &&
    !sources.some(source => source.source === 'policySettings')
  ) {
    sources.push({ source: 'policySettings', settings: {}, policyHelper })
  }
  const model = appState.mainLoopModel == null
    ? getMainLoopModel()
    : parseUserSpecifiedModel(appState.mainLoopModel)
  const effort = modelSupportsEffort(model)
    ? resolveAppliedEffort(model, appState?.effortValue)
    : undefined
  return {
    ...fresh,
    sources,
    applied: {
      model,
      effort: typeof effort === 'string' ? effort : null,
    },
  }
}

export async function stopSdkTask(
  taskId: string,
  context: SdkAppStateContext,
): Promise<void> {
  await stopTask(taskId, context)
}

export async function reloadSdkPlugins(
  context: SdkAppStateContext & {
    cwd: string
    loadCommands: typeof getCommands
    mcpServers: McpServerStatus[]
    agents?: Parameters<typeof parseAgentsFromJson>[0]
  },
): Promise<SDKControlReloadPluginsResponse> {
  const result = await refreshActivePlugins(context.setAppState)
  const [commands, pluginState] = await Promise.all([
    context.loadCommands(context.cwd),
    loadAllPluginsCacheOnly(),
  ])
  const customAgents = parseAgentsFromJson(context.agents ?? {})
  return {
    commands: commands.map(command => ({
      name: command.name,
      description: command.description,
      argumentHint: command.argumentHint || '',
    })),
    agents: [...result.agentDefinitions.allAgents, ...customAgents].map(agent => ({
      name: agent.agentType,
      description: agent.whenToUse,
      ...(agent.model === 'inherit' ? {} : { model: agent.model }),
    })),
    plugins: pluginState.enabled.map(plugin => ({
      name: plugin.name,
      path: plugin.path,
      source: plugin.source,
    })),
    mcpServers: context.mcpServers,
    error_count: result.error_count,
  }
}
