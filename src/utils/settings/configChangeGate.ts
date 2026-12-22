import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { SdkQueryScope } from '../sdkQueryScope.js'

type FileState = { kind: 'missing' } | { kind: 'file'; digest: string }
export type ConfigChangeTicket = {
  key: string
  generation: number
  paths: string[]
  states: FileState[]
}

async function capture(path: string): Promise<FileState> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const input = createReadStream(path)
    input.on('data', chunk => hash.update(chunk))
    input.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        resolve({ kind: 'missing' })
        return
      }
      reject(error)
    })
    input.on('end', () => resolve({ kind: 'file', digest: hash.digest('hex') }))
  })
}

const DIGEST_CONCURRENCY = 4

async function captureAll(paths: readonly string[]): Promise<FileState[]> {
  const states = new Array<FileState>(paths.length)
  let next = 0
  let failed = false
  let firstError: unknown
  async function worker(): Promise<void> {
    while (!failed && next < paths.length) {
      const index = next++
      try {
        states[index] = await capture(paths[index]!)
      } catch (error) {
        if (!failed) {
          failed = true
          firstError = error
        }
        return
      }
    }
  }
  await Promise.allSettled(Array.from(
    { length: Math.min(DIGEST_CONCURRENCY, paths.length) },
    () => worker(),
  ))
  if (failed) throw firstError
  return states
}

export type ConfigChangeLease = object

export class ConfigChangeGate {
  private generations = new WeakMap<ConfigChangeLease, Map<string, number>>()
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
    let generations = this.generations.get(lease)
    if (!generations) {
      generations = new Map()
      this.generations.set(lease, generations)
    }
    for (const path of sorted) generations.set(path, generation)
    const ticket = { key, generation, paths: sorted, states: [] as FileState[] }
    try {
      ticket.states = await captureAll(sorted)
      return ticket
    } catch (error) {
      this.finish(lease, ticket)
      throw error
    }
  }

  private matches(lease: ConfigChangeLease, ticket: ConfigChangeTicket): boolean {
    const generations = this.generations.get(lease)
    return generations !== undefined && ticket.paths.every(
      path => generations.get(path) === ticket.generation,
    )
  }

  private finish(lease: ConfigChangeLease, ticket: ConfigChangeTicket): void {
    const generations = this.generations.get(lease)
    if (!generations) return
    for (const path of ticket.paths) {
      if (generations.get(path) === ticket.generation) generations.delete(path)
    }
  }

  async isCurrent(lease: ConfigChangeLease, ticket: ConfigChangeTicket): Promise<boolean> {
    if (!this.matches(lease, ticket)) {
      this.finish(lease, ticket)
      return false
    }
    try {
      const states = await captureAll(ticket.paths)
      return this.matches(lease, ticket) && states.every(
        (state, index) => JSON.stringify(state) === JSON.stringify(ticket.states[index]),
      )
    } finally {
      this.finish(lease, ticket)
    }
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
