import {
  extractDangerousSettings,
  hasDangerousSettings,
} from '../../components/ManagedSettingsSecurityDialog/utils.js'
import { logForDebugging } from '../debug.js'
import type {
  HelperDiagnostic,
  HelperOutput,
  HelperRunErrorCode,
  PolicyHelperOsKey,
} from './policyHelperConfig.js'
import {
  runPolicyHelper,
  boundPolicyHelperFailureDiagnostic,
  type PolicyHelperRunResult,
} from './policyHelperRunner.js'
import {
  selectPolicyHelper,
  type PolicyHelperBaseDocument,
  type PolicyHelperSelection,
  type PolicyHelperSource,
} from './policyHelperSelection.js'
import {
  freezePolicyHelperSnapshot,
  getPolicyHelperSnapshot,
  getPolicyHelperState,
  type PolicyHelperDiagnosticEntry,
  type PolicyHelperState,
} from './policyHelperState.js'
import { resetSettingsCache } from './settingsCache.js'

export { getPolicyHelperSnapshot } from './policyHelperState.js'

export type PolicyHelperPassOptions = {
  document: PolicyHelperBaseDocument
  platform: PolicyHelperOsKey
  runner?: typeof runPolicyHelper
  schedule?: boolean
  startsSession?: boolean
  onChange?: () => void
}

export class PolicyHelperRefusalError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'PolicyHelperRefusalError'
  }
}

type HelperFailure = { code: HelperRunErrorCode; message: string }

export function recordPendingPolicyHelperRefusal(error: Error): void {
  getPolicyHelperState().pendingRefusal = error
}

export function clearPendingPolicyHelperRefusal(): void {
  getPolicyHelperState().pendingRefusal = undefined
}

export async function runPolicyHelperPass(
  options: PolicyHelperPassOptions,
  _owner?: object,
): Promise<void> {
  const state = getPolicyHelperState()
  const pendingRefusal = state.pendingRefusal
  const replacesSnapshot = state.snapshot !== undefined
  resetRuntime(state)
  if (pendingRefusal) {
    state.pendingRefusal = undefined
    throw pendingRefusal
  }
  const generation = state.generation
  state.onChange = options.onChange
  state.diagnosticSource = options.document.source
  const controller = new AbortController()
  state.abortController = controller
  const selection = selectPolicyHelper(options.document, options.platform)
  state.warnings = selection?.diagnostics ?? []

  if (!selection) {
    state.diagnosticSource = undefined
    state.abortController = undefined
    resetSettingsCache()
    return
  }

  if (selection.kind === 'invalid') {
    if (selection.diagnostics.some(diagnostic => diagnostic.startupFatal)) {
      state.diagnosticState = 'refuse_pending'
      resetSettingsCache()
      throw new PolicyHelperRefusalError(
        'startup_fatal',
        selection.diagnostics.find(diagnostic => diagnostic.startupFatal)?.message ??
          'policy helper configuration is invalid',
      )
    }
    state.abortController = undefined
    resetSettingsCache()
    return
  }

  state.diagnosticEntry = diagnosticEntry(selection)
  const startupFatal = selection.diagnostics.find(
    diagnostic => diagnostic.startupFatal,
  )
  if (selection.kind === 'helper' && !selection.fallback && startupFatal) {
    state.diagnosticState = 'refuse_pending'
    resetSettingsCache()
    throw new PolicyHelperRefusalError('startup_fatal', startupFatal.message)
  }
  if (selection.kind === 'default') {
    if (
      options.document.source === 'remote' &&
      !options.document.approved &&
      hasDangerousSettings(extractDangerousSettings(selection.fallback.settings))
    ) {
      state.diagnosticState = 'unverified'
      state.warnings = [
        ...state.warnings,
        {
          path: selection.fallback.sourceField,
          message: 'remote static policy payload consent_missing; publication refused',
          severity: 'warning',
          statusOnly: true,
        },
      ]
      state.abortController = undefined
      resetSettingsCache()
      return
    }
    publishSelection(
      state,
      generation,
      controller,
      options,
      selection,
      null,
      'default',
      replacesSnapshot,
    )
    return
  }

  if (
    options.document.source === 'remote' &&
    (!options.document.verified || !options.document.approved)
  ) {
    state.diagnosticState = 'unverified'
    state.warnings = [
      ...state.warnings,
      ...remoteVerificationDiagnostics(options.document),
    ]
    state.abortController = undefined
    resetSettingsCache()
    return
  }

  const runner = options.runner ?? runPolicyHelper
  state.runner = runner
  const execution = runner(selection.config, {
    fromPerOs: selection.fromPerOs,
    remote: options.document.source === 'remote',
    signal: controller.signal,
    isCurrent: () => isCurrent(state, generation, controller),
  })
  state.inFlight = execution
  let result: PolicyHelperRunResult
  try {
    result = await execution
  } finally {
    if (state.inFlight === execution) state.inFlight = undefined
  }
  assertCurrent(state, generation, controller)

  if (result.error) {
    if (selection.fallback) {
      publishSelection(
        state,
        generation,
        controller,
        options,
        selection,
        result.error,
        'default',
        replacesSnapshot,
      )
      return
    }
    state.defaultFailure = result.error
    const onFailure =
      selection.config.onFailure ??
      (options.document.source === 'remote' ? 'continue' : 'refuse')
    if (onFailure === 'continue') {
      publishSelection(
        state,
        generation,
        controller,
        options,
        selection,
        result.error,
        'base',
        replacesSnapshot,
      )
      return
    }
    if (options.document.source === 'remote' && options.startsSession === false) {
      state.diagnosticState = 'refuse_pending'
      state.abortController = undefined
      resetSettingsCache()
      return
    }
    resetSettingsCache()
    throw new PolicyHelperRefusalError(result.error.code, result.error.message)
  }

  publishSelection(
    state,
    generation,
    controller,
    options,
    selection,
    null,
    'helper',
    replacesSnapshot,
    result.output,
  )
}

export async function refreshPolicyHelper(): Promise<void> {
  const state = getPolicyHelperState()
  const snapshot = state.snapshot
  const config = snapshot?.config
  if (!snapshot || !config || state.refreshInFlight || state.inFlight) return

  const generation = state.generation
  state.abortController?.abort()
  const controller = new AbortController()
  state.abortController = controller
  state.refreshInFlight = true
  const runner = state.runner ?? runPolicyHelper
  const execution = runner(config, {
    fromPerOs: snapshot.fromPerOs,
    remote: snapshot.remote,
    signal: controller.signal,
    isCurrent: () => isCurrent(state, generation, controller),
  })
  state.inFlight = execution
  let result: PolicyHelperRunResult
  try {
    result = await execution
  } finally {
    if (state.generation === generation) state.refreshInFlight = false
    if (state.inFlight === execution) state.inFlight = undefined
  }
  assertCurrent(state, generation, controller)

  if (result.error) {
    const fallback = snapshot.fallback
    state.snapshot = freezePolicyHelperSnapshot(
      snapshot.serving === 'helper' && fallback
        ? {
            ...snapshot,
            serving: 'default',
            mergesOutput:
              fallback.mergesOutput || config.outputBehavior === 'merge',
            output: { managedSettings: fallback.settings },
            lastFailure: result.error,
          }
        : { ...snapshot, lastFailure: result.error },
    )
    resetSettingsCache()
    notifyPolicyHelperChange(state)
    return
  }

  state.snapshot = freezePolicyHelperSnapshot({
    ...snapshot,
    serving: 'helper',
    mergesOutput: config.outputBehavior === 'merge',
    output: result.output ?? {},
    lastFailure: undefined,
  })
  resetSettingsCache()
  notifyPolicyHelperChange(state)
}

export function retirePolicyHelper(_reason: string): void {
  const state = getPolicyHelperState()
  resetRuntime(state)
  resetSettingsCache()
}

export async function disposePolicyHelper(): Promise<void> {
  const state = getPolicyHelperState()
  resetRuntime(state)
  state.pendingRefusal = undefined
  resetSettingsCache()
  // Detach rather than await the execution: abort-aware cleanup must also work
  // for runners whose test double settles only after dispose returns.
}

export function getPolicyHelperDiagnostics(): {
  state: 'none' | 'ok' | 'refuse_pending' | 'unverified' | HelperRunErrorCode
  applied: 'none' | 'output' | 'fallback' | 'base'
  source?: PolicyHelperSource
  serving?: 'helper' | 'default' | 'base'
  entry?: PolicyHelperDiagnosticEntry
  failure?: HelperFailure
  warnings: HelperDiagnostic[]
} {
  const state = getPolicyHelperState()
  const snapshot = state.snapshot
  const failure = snapshot?.lastFailure ?? state.defaultFailure
  return {
    state:
      state.diagnosticState ??
      failure?.code ??
      (snapshot ? 'ok' : 'none'),
    applied: snapshot
      ? snapshot.serving === 'default'
        ? 'fallback'
        : snapshot.serving === 'base'
          ? 'base'
          : 'output'
      : 'none',
    ...(state.diagnosticEntry ? { entry: state.diagnosticEntry } : {}),
    ...(snapshot?.source ?? state.diagnosticSource
      ? { source: snapshot?.source ?? state.diagnosticSource }
      : {}),
    ...(snapshot ? { serving: snapshot.serving } : {}),
    ...(failure ? { failure } : {}),
    warnings: snapshot?.warnings ?? state.warnings,
  }
}

export function getPolicyHelperStatusDiagnostics(): Omit<
  ReturnType<typeof getPolicyHelperDiagnostics>,
  'entry' | 'failure' | 'warnings'
> & {
  entry?: Pick<PolicyHelperDiagnosticEntry, 'key' | 'path'>
  failure?: HelperFailure
  warnings: HelperDiagnostic[]
} {
  const diagnostics = getPolicyHelperDiagnostics()
  return {
    ...diagnostics,
    ...(diagnostics.entry
      ? {
          entry: {
            key: diagnostics.entry.key,
            ...(diagnostics.entry.path ? { path: diagnostics.entry.path } : {}),
          },
        }
      : {}),
    ...(diagnostics.failure
      ? { failure: boundPolicyHelperFailureDiagnostic(diagnostics.failure) }
      : {}),
    warnings: diagnostics.warnings.map(warning => ({
      ...warning,
      message: boundPolicyHelperFailureDiagnostic({
        code: 'exit_nonzero',
        message: warning.message,
      }).message,
    })),
  }
}

function notifyPolicyHelperChange(state: PolicyHelperState): void {
  try {
    state.onChange?.()
  } catch (error) {
    logForDebugging(
      `Policy helper change notification failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function publishSelection(
  state: PolicyHelperState,
  generation: number,
  controller: AbortController,
  options: PolicyHelperPassOptions,
  selected: Exclude<PolicyHelperSelection, { kind: 'invalid' }>,
  lastFailure: HelperFailure | null,
  serving: 'helper' | 'default' | 'base',
  replacesSnapshot: boolean,
  output?: HelperOutput,
): void {
  assertCurrent(state, generation, controller)
  const fallback = selected.fallback
  const payload =
    output?.managedSettings ??
    (serving === 'default'
      ? fallback?.settings
      : serving === 'base'
        ? selected.baseSettings
        : undefined)
  const warnings = serving === 'base'
    ? [
        ...selected.diagnostics,
        {
          path: `policyHelpers.${selected.entryKey}`,
          message: `policyHelpers entry skipped (onFailure "continue"): ${lastFailure?.message ?? 'helper failed'}; flash started without the helper's output`,
          severity: 'warning' as const,
          statusOnly: true,
        },
      ]
    : selected.diagnostics
  state.snapshot = freezePolicyHelperSnapshot({
    config: selected.kind === 'helper' ? selected.config : null,
    fromPerOs: selected.kind === 'helper' ? selected.fromPerOs : false,
    source: options.document.source,
    entryKey: selected.entryKey,
    serving: selected.kind === 'default' ? 'default' : serving,
    remote: options.document.source === 'remote',
    mergesOutput:
      selected.kind === 'default'
        ? selected.fallback.mergesOutput
        : serving === 'default'
          ? fallback?.mergesOutput === true ||
            selected.config.outputBehavior === 'merge'
          : serving === 'helper' && selected.config.outputBehavior === 'merge',
    baseSettings: selected.baseSettings,
    output: output ?? { managedSettings: payload },
    warnings,
    fallback,
    lastFailure: lastFailure ?? undefined,
  })
  state.defaultFailure = undefined
  state.diagnosticState = undefined
  state.warnings = state.snapshot.warnings
  state.diagnosticEntry = diagnosticEntry(selected)
  resetSettingsCache()
  scheduleRefresh(state, generation, options, selected)
  if (replacesSnapshot) notifyPolicyHelperChange(state)
}

function scheduleRefresh(
  state: PolicyHelperState,
  generation: number,
  options: PolicyHelperPassOptions,
  selected: Exclude<PolicyHelperSelection, { kind: 'invalid' }>,
): void {
  if (selected.kind !== 'helper' || options.schedule === false) return
  const interval = selected.config.refreshIntervalMs ?? 0
  if (interval <= 0) return
  if (state.refreshTimer) clearInterval(state.refreshTimer)
  const timer = setInterval(() => {
    if (state.generation !== generation) return
    return refreshPolicyHelper().catch(error => {
      const expectedCancellation =
        error instanceof PolicyHelperRefusalError &&
        error.code === 'aborted' &&
        state.generation !== generation
      if (expectedCancellation) return
      if (getPolicyHelperState() !== state || state.generation !== generation) {
        return
      }
      const failure = {
        code: 'exit_nonzero' as const,
        message: error instanceof Error ? error.message : String(error),
      }
      if (state.snapshot) {
        state.snapshot = freezePolicyHelperSnapshot({
          ...state.snapshot,
          lastFailure: failure,
        })
      } else {
        state.defaultFailure = failure
      }
      resetSettingsCache()
      notifyPolicyHelperChange(state)
    })
  }, interval)
  if (typeof timer === 'object' && 'unref' in timer) timer.unref()
  state.refreshTimer = timer
}

function resetRuntime(state: PolicyHelperState): void {
  state.generation++
  if (state.refreshTimer) clearInterval(state.refreshTimer)
  state.refreshTimer = undefined
  state.abortController?.abort()
  state.abortController = undefined
  state.inFlight = undefined
  state.refreshInFlight = false
  state.snapshot = undefined
  state.defaultFailure = undefined
  state.runner = undefined
  state.onChange = undefined
  state.warnings = []
  state.diagnosticState = undefined
  state.diagnosticSource = undefined
  state.diagnosticEntry = undefined
}

function isCurrent(
  state: PolicyHelperState,
  generation: number,
  controller: AbortController,
): boolean {
  return (
    getPolicyHelperState() === state &&
    state.generation === generation &&
    !controller.signal.aborted
  )
}

function assertCurrent(
  state: PolicyHelperState,
  generation: number,
  controller: AbortController,
): void {
  if (!isCurrent(state, generation, controller)) {
    throw new PolicyHelperRefusalError(
      'aborted',
      'policy helper execution was cancelled',
    )
  }
}

function diagnosticEntry(
  selection: Exclude<PolicyHelperSelection, { kind: 'invalid' }>,
): PolicyHelperDiagnosticEntry {
  return selection.kind === 'helper'
    ? {
        key: selection.entryKey,
        path: selection.config.path,
        script: selection.config.script,
      }
    : { key: selection.entryKey }
}

function remoteVerificationDiagnostics(
  document: PolicyHelperBaseDocument,
): HelperDiagnostic[] {
  const warnings: HelperDiagnostic[] = []
  if (!document.verified) {
    warnings.push({
      path: 'policyHelpers',
      message: 'remote policy helper is unverified; execution refused',
      severity: 'warning',
      statusOnly: true,
    })
  }
  if (!document.approved) {
    warnings.push({
      path: 'policyHelpers',
      message: 'remote policy helper consent_missing; execution refused',
      severity: 'warning',
      statusOnly: true,
    })
  }
  return warnings
}
