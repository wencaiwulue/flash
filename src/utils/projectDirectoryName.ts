import { hasExplicitClaudeConfigHome } from './envUtils.js'

const PROJECT_NAME = /^[A-Za-z0-9_-]{1,64}$/
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i
let pinned = false
let pinnedName: string | undefined

function readProjectDirectoryName(): string | undefined {
  if (!hasExplicitClaudeConfigHome()) return undefined
  const value = process.env.CLAUDE_CODE_PROJECT_DIR_NAME
  if (!value || !PROJECT_NAME.test(value) || WINDOWS_RESERVED.test(value)) {
    return undefined
  }
  return value
}

export function getProjectDirectoryName(): string | undefined {
  return pinned ? pinnedName : readProjectDirectoryName()
}

export function pinProjectDirectoryName(): void {
  pinnedName = readProjectDirectoryName()
  pinned = true
}

export function resetProjectDirectoryNameForTests(): void {
  pinned = false
  pinnedName = undefined
}
