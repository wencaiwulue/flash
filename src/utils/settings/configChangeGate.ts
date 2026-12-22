import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { SdkQueryScope } from '../sdkQueryScope.js'

type FileState = { kind: 'missing' } | { kind: 'file'; digest: string }
export type ConfigChangeTicket = {
  key: string
  generation: number
  paths: string[]
  states: FileState[]
}

async function capture(path: string): Promise<FileState> {
  try {
    const content = await readFile(path)
    return { kind: 'file', digest: createHash('sha256').update(content).digest('hex') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    throw error
  }
}

export type ConfigChangeLease = object

export class ConfigChangeGate {
  private generations = new WeakMap<ConfigChangeLease, { key: string; generation: number }>()
  private counters = new WeakMap<ConfigChangeLease, number>()
  private leases = new WeakMap<SdkQueryScope, Map<string, Set<ConfigChangeLease>>>()
  private owners = new WeakMap<ConfigChangeLease, { scope: SdkQueryScope; consumer: string }>()

  acquire(scope: SdkQueryScope, consumer: string): ConfigChangeLease {
    const lease = {}
    let consumers = this.leases.get(scope)
    if (!consumers) {
      consumers = new Map()
      this.leases.set(scope, consumers)
    }
    let values = consumers.get(consumer)
    if (!values) {
      values = new Set()
      consumers.set(consumer, values)
    }
    values.add(lease)
    this.owners.set(lease, { scope, consumer })
    return lease
  }

  async begin(lease: ConfigChangeLease, paths: readonly string[]): Promise<ConfigChangeTicket> {
    const sorted = [...new Set(paths)].sort()
    const key = sorted.join('\0')
    const generation = (this.counters.get(lease) ?? 0) + 1
    this.counters.set(lease, generation)
    this.generations.set(lease, { key, generation })
    return { key, generation, paths: sorted, states: await Promise.all(sorted.map(capture)) }
  }

  async isCurrent(lease: ConfigChangeLease, ticket: ConfigChangeTicket): Promise<boolean> {
    const before = this.generations.get(lease)
    if (before?.key !== ticket.key || before.generation !== ticket.generation) return false
    const states = await Promise.all(ticket.paths.map(capture))
    const after = this.generations.get(lease)
    if (after?.key !== ticket.key || after.generation !== ticket.generation) return false
    return states.every((state, index) => JSON.stringify(state) === JSON.stringify(ticket.states[index]))
  }

  dispose(lease: ConfigChangeLease): void {
    this.generations.delete(lease)
    this.counters.delete(lease)
    const owner = this.owners.get(lease)
    if (!owner) return
    this.leases.get(owner.scope)?.get(owner.consumer)?.delete(lease)
    this.owners.delete(lease)
  }

  disposeScope(scope: SdkQueryScope): void {
    for (const values of this.leases.get(scope)?.values() ?? []) {
      for (const lease of values) {
        this.generations.delete(lease)
        this.counters.delete(lease)
        this.owners.delete(lease)
      }
    }
    this.leases.delete(scope)
  }
}

export const configChangeGate = new ConfigChangeGate()
