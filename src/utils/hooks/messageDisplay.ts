import { randomUUID } from 'node:crypto'
import type { SDKAssistantMessage, SDKMessage } from '../../entrypoints/agentSdkTypes.js'
import { executeMessageDisplayHooks } from '../hooks.js'

type Batch = { delta: string; index: number; final: boolean }
async function displayDelta(turnId: string, messageId: string, batch: Batch): Promise<string> {
  let replacement: string | undefined
  try {
    for await (const result of executeMessageDisplayHooks({
      turn_id: turnId, message_id: messageId,
      index: batch.index, final: batch.final, delta: batch.delta,
    })) {
      if (result.displayContent !== undefined) replacement = result.displayContent
    }
  } catch {
    return batch.delta
  }
  return replacement === undefined ? batch.delta : replacement
}

export class InteractiveMessageDisplay {
  private readonly id = randomUUID()
  private raw = ''
  private index = 0
  private sawText = false
  private abandoned = false
  private finished = false
  private queue: Batch[] = []
  private inFlight = new Set<Promise<void>>()
  private appendChain: Promise<void> = Promise.resolve()
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly options: {
    turnId: string
    onDelta: (delta: string) => void
  }) {}

  async push(delta: string): Promise<void> {
    if (this.abandoned || this.finished || !delta) return
    this.sawText = true
    this.raw += delta
    let newline = this.raw.indexOf('\n')
    while (newline !== -1) {
      this.enqueue(this.raw.slice(0, newline + 1), false)
      this.raw = this.raw.slice(newline + 1)
      newline = this.raw.indexOf('\n')
    }
    if (this.raw) {
      if (this.timer) clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        if (this.abandoned || this.finished || !this.raw) return
        this.enqueue(this.raw, false)
        this.raw = ''
      }, 100)
    }
    await this.drain()
  }

  async flush(): Promise<void> {
    if (this.abandoned || this.finished) return
    if (this.timer) clearTimeout(this.timer)
    if (this.raw) {
      this.enqueue(this.raw, false)
      this.raw = ''
    }
    await this.drainAll()
  }

  async finish(): Promise<void> {
    if (this.finished) {
      await this.appendChain
      return
    }
    this.finished = true
    if (this.timer) clearTimeout(this.timer)
    if (this.sawText) {
      if (this.raw) {
        this.enqueue(this.raw, true)
        this.raw = ''
      } else this.enqueue('', true)
    }
    await this.drain()
    await this.appendChain
  }

  get isAbandoned(): boolean {
    return this.abandoned
  }

  get messageId(): string {
    return this.id
  }

  abandon(): void {
    this.abandoned = true
    this.finished = true
    if (this.timer) clearTimeout(this.timer)
    this.queue = []
    this.raw = ''
  }

  private enqueue(delta: string, final: boolean): void {
    if (this.abandoned) return
    this.queue.push({ delta, final, index: this.index++ })
    void this.pump()
  }

  private async pump(): Promise<void> {
    while (
      this.queue.length > 0 &&
      this.inFlight.size < 3 &&
      !(this.queue[0]!.final && this.inFlight.size > 0)
    ) {
      const batch = this.queue.shift()!
      const operation = displayDelta(this.options.turnId, this.id, batch)
      const appended = this.appendChain.then(async () => {
        const value = await operation
        if (!this.abandoned) this.options.onDelta(value)
      }).catch(() => {
        if (!this.abandoned) this.options.onDelta(batch.delta)
      })
      this.appendChain = appended
      this.inFlight.add(appended)
      void appended.finally(() => {
        this.inFlight.delete(appended)
        void this.pump()
      })
    }
  }

  private async drain(): Promise<void> {
    await this.pump()
    if (!this.finished) return
    await this.drainAll()
  }

  private async drainAll(): Promise<void> {
    await this.pump()
    while (this.queue.length > 0 || this.inFlight.size > 0) {
      await Promise.all([...this.inFlight])
      await this.pump()
    }
  }
}

function originalText(message: SDKAssistantMessage): string | undefined {
  const text = message.message.content.filter(block => block.type === 'text')
  if (text.length === 0) return undefined
  return text.map(block => block.text).join('')
}

export class CompletedMessageDisplay {
  private turnId = randomUUID()
  private replacement: string | undefined

  async transform<T extends SDKMessage>(message: T): Promise<T> {
    if (message.type === 'user') {
      const content = message.message.content
      const isToolResult =
        ('toolUseResult' in message && message.toolUseResult !== undefined) ||
        (Array.isArray(content) && content.some(block => block.type === 'tool_result'))
      if (
        !message.isSynthetic &&
        !('isMeta' in message && message.isMeta) &&
        !('isReplay' in message && message.isReplay) &&
        !isToolResult
      ) {
        this.turnId = message.uuid ?? this.turnId
        this.replacement = undefined
      }
      return message
    }
    if (message.type === 'assistant') {
      const original = originalText(message)
      if (original === undefined) return message
      const messageId = randomUUID()
      const replacement = await displayDelta(this.turnId, messageId, {
        delta: original, index: 0, final: true,
      })
      this.replacement = replacement
      let replaced = false
      return {
        ...message,
        message: {
          ...message.message,
          content: message.message.content.map(block => {
            if (block.type !== 'text') return block
            if (!replaced) {
              replaced = true
              return { ...block, text: replacement }
            }
            return { ...block, text: '' }
          }),
        },
      } as T
    }
    if (message.type === 'result' && message.subtype === 'success' && this.replacement !== undefined) {
      const transformed = { ...message, result: this.replacement } as T
      this.replacement = undefined
      return transformed
    }
    return message
  }
}
