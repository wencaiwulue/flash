import { getScopedStore } from '../sdkQueryScope.js'
import type {
  HelperConfig,
  HelperDiagnostic,
  HelperOutput,
  HelperRunErrorCode,
  StaticPolicyPayload,
} from './policyHelperConfig.js'
import type { runPolicyHelper } from './policyHelperRunner.js'
import type { PolicyHelperSource } from './policyHelperSelection.js'
import type { SettingsJson } from './types.js'

export type PolicyHelperSnapshot = {
  config: HelperConfig | null
  fromPerOs: boolean
  source: PolicyHelperSource
  entryKey: string
  serving: 'helper' | 'default'
  remote: boolean
  mergesOutput: boolean
  baseSettings: SettingsJson
  output: HelperOutput
  warnings: HelperDiagnostic[]
  fallback?: StaticPolicyPayload
  lastFailure?: { code: HelperRunErrorCode; message: string }
}

export type PolicyHelperDiagnosticEntry = {
  key: string
  path?: string
  script?: string
}

export type PolicyHelperState = {
  snapshot?: PolicyHelperSnapshot
  generation: number
  refreshInFlight: boolean
  inFlight?: Promise<unknown>
  refreshTimer?: ReturnType<typeof setInterval>
  abortController?: AbortController
  defaultFailure?: { code: HelperRunErrorCode; message: string }
  pendingRefusal?: Error
  runner?: typeof runPolicyHelper
  warnings: HelperDiagnostic[]
  diagnosticState?: 'refuse_pending' | 'unverified'
  diagnosticEntry?: PolicyHelperDiagnosticEntry
}

const STORE = Symbol('policy-helper-runtime')

export function getPolicyHelperState(): PolicyHelperState {
  return getScopedStore(STORE, () => ({
    generation: 0,
    refreshInFlight: false,
    warnings: [],
  }))
}

export function getPolicyHelperSnapshot(): PolicyHelperSnapshot | undefined {
  return getPolicyHelperState().snapshot
}

export function freezePolicyHelperSnapshot(
  snapshot: PolicyHelperSnapshot,
): PolicyHelperSnapshot {
  return deepFreeze(structuredClone(snapshot))
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}
