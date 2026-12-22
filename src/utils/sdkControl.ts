import { collectContextData } from '../commands/context/context-noninteractive.js'
import type { AppState } from '../state/AppStateStore.js'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import {
  getAdditionalDirectoriesForClaudeMd,
  getFlagSettingsInline,
  setAdditionalDirectoriesForClaudeMd,
  setFlagSettingsInline,
  setMainLoopModelOverride,
} from '../bootstrap/state.js'
import { getMainLoopModel, parseUserSpecifiedModel } from './model/model.js'
import { stopTask } from '../tasks/stopTask.js'
import { getSettingsWithSources } from './settings/settings.js'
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

export async function registerSdkRepoRoot(options: SdkAppStateContext & {
  directory: string
  cwd: string
  launchAdditionalDirectories: string[]
  applyDirectories: (resolved: string) => Promise<void>
  refreshSandbox: () => void
  runDirectoryAdded: (resolved: string) => Promise<void>
  reloadClaudeMd?: () => void | Promise<void>
  reloadPlugins?: () => void | Promise<void>
  reloadSkills?: () => void | Promise<void>
  signal: AbortSignal
}): Promise<{ directory: string }> {
  validateRepoRootSpelling(options.directory)
  options.signal.throwIfAborted()

  const candidate = await realpath(resolve(options.cwd, options.directory))
  if (!(await stat(candidate)).isDirectory()) {
    throw new Error(`Repository root is not a directory: ${candidate}`)
  }
  const launchRoots = await Promise.all(
    [options.cwd, ...options.launchAdditionalDirectories].map(directory =>
      realpath(resolve(options.cwd, directory)),
    ),
  )
  if (!launchRoots.some(root => isStrictChild(root, candidate))) {
    throw new Error('Repository root must be a strict child of the launch working directories')
  }

  const launchRootSet = new Set(launchRoots)
  for (const registered of options.getAppState().toolPermissionContext
    .additionalWorkingDirectories.keys()) {
    let existing: string
    try {
      existing = await realpath(registered)
    } catch {
      continue
    }
    if (existing === candidate) {
      throw new Error(`Repository root is already registered: ${candidate}`)
    }
    if (launchRootSet.has(existing) && isStrictChild(existing, candidate)) continue
    if (isStrictChild(existing, candidate) || isStrictChild(candidate, existing)) {
      throw new Error(`Repository root overlaps an existing registration: ${candidate}`)
    }
  }

  options.signal.throwIfAborted()
  await options.applyDirectories(candidate)
  const additionalDirectories = getAdditionalDirectoriesForClaudeMd()
  if (!additionalDirectories.includes(candidate)) {
    setAdditionalDirectoriesForClaudeMd([...additionalDirectories, candidate])
  }
  options.refreshSandbox()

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

  await options.reloadClaudeMd?.()
  await options.reloadPlugins?.()
  await options.reloadSkills?.()
  return { directory: candidate }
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

export function applySdkFlagSettings(settings: Record<string, unknown>): void {
  const previousModel = getMainLoopModel()
  const merged = { ...(getFlagSettingsInline() ?? {}), ...settings }
  for (const key of Object.keys(merged)) {
    if (merged[key] === null) delete merged[key]
  }
  setFlagSettingsInline(merged)
  settingsChangeDetector.notifyChange('flagSettings')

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
