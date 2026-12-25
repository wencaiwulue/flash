import { randomUUID } from 'crypto'
import { getSessionId } from '../bootstrap/state.js'
import { getHookOwnerContext } from './hooks/hookOwnerContext.js'

type CronOwnerState = {
  refCount: number
  status: 'open' | 'closing' | 'closed'
}

const owners = new Map<string, CronOwnerState>()
let hostOwnerKey: string | undefined

function ensureHostOwner(): string {
  const key = getSessionId()
  if (hostOwnerKey !== key) {
    if (hostOwnerKey) owners.delete(hostOwnerKey)
    hostOwnerKey = key
    owners.set(key, { refCount: 1, status: 'open' })
  }
  return key
}

/** Returns the per-query owner, or the REPL owner that follows session switches. */
export function getCurrentCronOwnerKey(): string {
  return getHookOwnerContext()?.cronOwnerKey ?? ensureHostOwner()
}

export function acquireCronOwner(): string {
  const key = `sdk-query:${randomUUID()}`
  owners.set(key, { refCount: 1, status: 'open' })
  return key
}

export function retainCronOwner(key: string): void {
  const owner = owners.get(key)
  if (owner && key !== hostOwnerKey) owner.refCount++
}

export function releaseCronOwner(key: string): void {
  const owner = owners.get(key)
  if (!owner || key === hostOwnerKey) return
  owner.refCount = Math.max(0, owner.refCount - 1)
  if (owner.refCount === 0 && owner.status === 'closed') owners.delete(key)
}

export function beginCronOwnerClose(key: string): void {
  const owner = owners.get(key)
  if (owner?.status === 'open') owner.status = 'closing'
}

export function finishCronOwnerClose(key: string): void {
  const owner = owners.get(key)
  if (owner) owner.status = 'closed'
}

export function isCronOwnerOpen(key: string): boolean {
  return owners.get(key)?.status === 'open'
}
