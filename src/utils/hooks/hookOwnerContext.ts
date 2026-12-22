import { getQueryScope, getScopedStore } from '../sdkQueryScope.js'

export type HookOwnerContext = Readonly<{
  sessionId: string
  /** Runtime cron identity; unlike sessionId, unique across concurrent queries. */
  cronOwnerKey?: string
  promptId: string | undefined
  transcriptPath: string
  cwd: string
}>

type OwnerStore = { value: HookOwnerContext | undefined }

const ownerStoreKey = Symbol('wp2-hook-owner-context')

function store(): OwnerStore {
  return getScopedStore(ownerStoreKey, (): OwnerStore => ({ value: undefined }))
}

export function getHookOwnerContext(): HookOwnerContext | undefined {
  if (getQueryScope().id === 0) return undefined
  return store().value
}

export function setHookOwnerContext(context: HookOwnerContext): void {
  store().value = Object.freeze({ ...context })
}

export function setHookOwnerPromptId(promptId: string): void {
  const current = getHookOwnerContext()
  if (!current) return
  store().value = Object.freeze({ ...current, promptId })
}
