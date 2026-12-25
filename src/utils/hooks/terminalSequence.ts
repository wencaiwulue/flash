import { getScopedStore } from '../sdkQueryScope.js'
import { logForDebugging } from '../debug.js'

export type TerminalSequenceWriter = { write(sequence: string): void }
const writerKey = Symbol('terminal-sequence-writer')
const defaultWriter: TerminalSequenceWriter = {
  write(sequence) { process.stderr.write(sequence) },
}
type WriterHolder = { current: TerminalSequenceWriter }
function holder(): WriterHolder {
  return getScopedStore(writerKey, () => ({ current: defaultWriter }))
}
function writer(): TerminalSequenceWriter { return holder().current }
export function setTerminalSequenceWriter(value: TerminalSequenceWriter): () => void {
  const current = holder()
  const previous = current.current
  current.current = value
  return () => { current.current = previous }
}

function osc(value: string, start: number): { sequence: string; end: number } | undefined {
  if (!value.startsWith('\x1b]', start)) return undefined
  const semicolon = value.indexOf(';', start + 2)
  if (semicolon === -1) return undefined
  const command = value.slice(start + 2, semicolon)
  if (!['0', '1', '2', '9', '99', '777'].includes(command)) return undefined
  let index = semicolon + 1
  let body = ''
  while (index < value.length) {
    const code = value.charCodeAt(index)
    if (code === 7) {
      return finish(command, body, value.slice(start, index + 1), index + 1)
    }
    if (code === 27 && value[index + 1] === '\\') {
      return finish(command, body, value.slice(start, index + 2), index + 2)
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return undefined
    body += value[index]
    index++
  }
  return undefined
}
function finish(command: string, body: string, sequence: string, end: number) {
  if (command === '9' && /^\d/.test(body) && !/^4;[0-3](?:;(?:\d{1,2}|100))?$/.test(body)) {
    return undefined
  }
  return { sequence, end }
}

export function sanitizeTerminalSequence(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  let index = 0
  while (index < value.length) {
    if (value.charCodeAt(index) === 7) { index++; continue }
    const parsed = osc(value, index)
    if (!parsed) return undefined
    index = parsed.end
  }
  return value
}

export function redactTerminalSequenceForDiagnostics(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactTerminalSequenceForDiagnostics)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== 'terminalSequence')
      .map(([key, item]) => [key, redactTerminalSequenceForDiagnostics(item)]))
  }
  return value
}

export function redactTerminalSequenceTextForDiagnostics(value: string): string {
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value
  try {
    return JSON.stringify(redactTerminalSequenceForDiagnostics(JSON.parse(trimmed)))
  } catch {
    return '[redacted unparseable hook JSON output]'
  }
}

export function emitTerminalSequence(value: unknown): void {
  const sequence = sanitizeTerminalSequence(value)
  if (sequence === undefined) {
    if (value !== undefined) logForDebugging('Rejected invalid terminalSequence from hook output', { level: 'warn' })
    return
  }
  try { writer().write(sequence) } catch {
    logForDebugging('terminalSequence writer failed', { level: 'warn' })
  }
}
