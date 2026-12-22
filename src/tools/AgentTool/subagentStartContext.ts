import type { Message } from '../../types/message.js'

export function missingSubagentStartContexts(
  messages: Message[],
  contexts: string[],
): string[] {
  if (contexts.length === 0) return []
  const missing = new Set(contexts)
  for (const message of messages) {
    if (
      message.type === 'attachment' &&
      message.attachment.type === 'hook_additional_context' &&
      message.attachment.hookEvent === 'SubagentStart'
    ) {
      const content: unknown = message.attachment.content
      const normalized = typeof content === 'string' ? [content] : content
      for (const item of normalized as string[]) missing.delete(item)
      if (missing.size === 0) return []
    }
  }
  return contexts.filter(context => missing.has(context))
}
