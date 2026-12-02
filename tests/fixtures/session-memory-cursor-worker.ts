import { SessionMemoryCursorManager } from '../../src/services/SessionMemory/sessionMemoryUtils.ts'

const [baseDir, label, countRaw] = Bun.argv.slice(2)
if (!baseDir || !label || !countRaw) {
  throw new Error('usage: session-memory-cursor-worker <dir> <label> <count>')
}

const manager = new SessionMemoryCursorManager(baseDir)
const count = Number(countRaw)
const errors: Record<string, number> = {}

for (let index = 0; index < count; index++) {
  try {
    manager.setLastSummarizedMessageId(`${label}-${index}`, label)
  } catch (error) {
    const code = String(
      (error as { code?: unknown })?.code ?? (error as Error).name,
    )
    errors[code] = (errors[code] ?? 0) + 1
  }
}

process.stdout.write(JSON.stringify({ label, count, errors }))
if (Object.keys(errors).length > 0) {
  process.exitCode = 1
}
