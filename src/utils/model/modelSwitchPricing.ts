import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { getPromptCache1hEligible } from '../../bootstrap/state.js'
import { isRemoteManagedSettingsConfirmed } from '../../services/remoteManagedSettings/syncCacheState.js'
import type { Message } from '../../types/message.js'
import {
  getPolicySettingsOrigin,
  getSettingsForSource,
} from '../settings/settings.js'
import { getParentManagedSettings } from '../settings/managedSettingsRuntime.js'
import { getPolicyHelperSnapshot } from '../settings/policyHelperState.js'
import { isEnvTruthy } from '../envUtils.js'
import {
  getTokenUsage,
  tokenCountFromLastAPIResponse,
} from '../tokens.js'
import {
  COST_TIER_5_25,
  MODEL_COSTS,
  type ModelCosts,
} from '../modelCost.js'
import { canonicalizeModelForMatch } from './model.js'

export type ModelSwitchSource = 'command' | 'picker' | 'sdk' | 'auto' | 'resume'
export type CacheTTL = '5m' | '1h'
export type PricingSource = 'configured' | 'catalog' | 'default'

export type ModelSwitchFields = {
  from_model: string
  to_model: string
  requested_model: string | null
  context_tokens: number
  prompt_cache_warm: boolean
  cache_ttl: CacheTTL
  estimated_cache_write_usd: number
  pricing: PricingSource
  source: ModelSwitchSource
}

export type ManagedPricingRate = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type CompiledModelPricing = {
  multiplier: number
  exact: Map<string, ModelCosts>
  builtin: Map<string, ModelCosts>
}

const MISSING = Symbol('missing-model-pricing')
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function own(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function finiteNonnegative(value: unknown, path: string): number {
  if (
    typeof value !== 'number' || !Number.isFinite(value) ||
    value < 0 || value > 10_000
  ) {
    throw new Error(`Invalid managed modelPricing.${path}`)
  }
  return value
}

function lastResponse(messages: readonly Message[]): {
  usage: Usage
  timestamp: string
  model: string
} | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    const usage = getTokenUsage(message)
    if (usage && message.type === 'assistant') {
      return { usage, timestamp: message.timestamp, model: message.message.model }
    }
  }
  return undefined
}

export function getLastResponseModel(messages: readonly Message[]): string | undefined {
  return lastResponse(messages)?.model
}

export function getModelSwitchCacheTTL(messages: readonly Message[]): CacheTTL {
  const creation = lastResponse(messages)?.usage.cache_creation
  if ((creation?.ephemeral_1h_input_tokens ?? 0) > 0) return '1h'
  if ((creation?.ephemeral_5m_input_tokens ?? 0) > 0) return '5m'
  return getPromptCache1hEligible() ? '1h' : '5m'
}

export function compileManagedModelPricing(
  value: unknown,
): CompiledModelPricing | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error('Invalid managed modelPricing')
  const multiplier = value.multiplier === undefined ? 1 : value.multiplier
  if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 10) {
    throw new Error('Invalid managed modelPricing.multiplier')
  }
  if (value.overrides !== undefined && !isRecord(value.overrides)) {
    throw new Error('Invalid managed modelPricing.overrides')
  }
  const exact = new Map<string, ModelCosts>()
  const builtin = new Map<string, ModelCosts>()
  for (const [model, row] of Object.entries(value.overrides ?? {})) {
    if (model.length === 0 || FORBIDDEN_KEYS.has(model) || !isRecord(row)) {
      throw new Error(`Invalid managed modelPricing.overrides.${model}`)
    }
    const costs: ModelCosts = {
      inputTokens: finiteNonnegative(row.input, `${model}.input`),
      outputTokens: finiteNonnegative(row.output, `${model}.output`),
      promptCacheReadTokens: finiteNonnegative(row.cacheRead, `${model}.cacheRead`),
      promptCacheWriteTokens: finiteNonnegative(row.cacheWrite, `${model}.cacheWrite`),
      webSearchRequests: COST_TIER_5_25.webSearchRequests,
    }
    if (!exact.has(model)) exact.set(model, costs)
    const canonical = canonicalizeModelForMatch(model)
    if (Object.prototype.hasOwnProperty.call(MODEL_COSTS, canonical)) {
      const builtinKey = canonical.toLowerCase()
      if (!builtin.has(builtinKey)) builtin.set(builtinKey, costs)
    }
  }
  return { multiplier, exact, builtin }
}

export function readManagedModelPricing(): CompiledModelPricing | undefined {
  const policy = getSettingsForSource('policySettings') as Record<string, unknown> | null
  const origin = getPolicySettingsOrigin()
  const parent = getParentManagedSettings() as Record<string, unknown> | undefined
  const parentHasPricing = parent !== undefined && own(parent, 'modelPricing')
  const helperSnapshot = getPolicyHelperSnapshot()
  const hasHelperPolicy = helperSnapshot?.output.managedSettings !== undefined
  const hasLocalHelperPolicy = hasHelperPolicy && helperSnapshot?.remote === false
  const policyValue = policy && (origin !== 'hkcu' || hasHelperPolicy) && own(policy, 'modelPricing')
    ? policy.modelPricing
    : MISSING
  // HKCU is user-writable and never supplies managed pricing. A local helper's
  // own composed policy is not made untrusted by another remote cache's origin.
  if (policyValue !== MISSING) {
    if (origin === 'remote' && !hasLocalHelperPolicy && !isRemoteManagedSettingsConfirmed()) return undefined
    return compileManagedModelPricing(policyValue)
  }
  if (
    isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST) &&
    parentHasPricing
  ) {
    return compileManagedModelPricing(parent.modelPricing)
  }
  return undefined
}

function catalogFor(model: string): { costs: ModelCosts; known: boolean } {
  const canonical = canonicalizeModelForMatch(model) as keyof typeof MODEL_COSTS
  if (Object.prototype.hasOwnProperty.call(MODEL_COSTS, canonical)) {
    return { costs: MODEL_COSTS[canonical]!, known: true }
  }
  return { costs: COST_TIER_5_25, known: false }
}

export function estimateCacheWriteUsd(
  toModel: string,
  contextTokens: number,
  cacheTTL: CacheTTL,
  managed = readManagedModelPricing(),
): { estimated_cache_write_usd: number; pricing: PricingSource } {
  const exact = managed?.exact.get(toModel)
  const override = exact ?? managed?.builtin.get(
    canonicalizeModelForMatch(toModel).toLowerCase(),
  )
  const catalog = catalogFor(toModel)
  const multiplier = override || catalog.known ? managed?.multiplier ?? 1 : 1
  const rate = override?.promptCacheWriteTokens ??
    catalog.costs.promptCacheWriteTokens * (cacheTTL === '1h' && !override ? 2 : 1)
  const usd = Math.round((contextTokens * rate * multiplier / 1_000_000) * 10_000) / 10_000
  return {
    estimated_cache_write_usd: usd,
    pricing: override ? 'configured' : catalog.known
      ? multiplier !== 1 ? 'configured' : 'catalog'
      : 'default',
  }
}

export function buildModelSwitchFields(options: {
  fromModel: string
  toModel: string
  requestedModel: string | null
  source: ModelSwitchSource
  getMessages: () => readonly Message[]
  now?: () => number
}): ModelSwitchFields {
  const messages = options.getMessages()
  const cacheTTL = getModelSwitchCacheTTL(messages)
  const response = lastResponse(messages)
  const now = (options.now ?? Date.now)()
  const elapsed = response ? now - Date.parse(response.timestamp) : Number.NaN
  const ttlMs = cacheTTL === '1h' ? 3_600_000 : 300_000
  const contextTokens = tokenCountFromLastAPIResponse([...messages])
  return {
    from_model: options.fromModel,
    to_model: canonicalizeModelForMatch(options.toModel),
    requested_model: options.requestedModel,
    context_tokens: contextTokens,
    prompt_cache_warm: Number.isFinite(elapsed) && elapsed >= 0 && elapsed < ttlMs,
    cache_ttl: cacheTTL,
    ...estimateCacheWriteUsd(options.toModel, contextTokens, cacheTTL),
    source: options.source,
  }
}
