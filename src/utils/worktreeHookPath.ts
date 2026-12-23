import { lstat, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import stripAnsi from 'strip-ansi'
import type { HookOutsideReplResult } from './hooks.js'

const MAX_CREATE_DIAGNOSTIC_LENGTH = 240

export type WorktreeHookPathBoundary =
  | { kind: 'git'; repoRoot: string }
  | { kind: 'non-git'; baseCwd: string }

function lastNonEmptyLine(output: string): string {
  return stripAnsi(output)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .at(-1) ?? ''
}

/** Merge WorktreeCreate output only after every matching hook has succeeded. */
export function parseWorktreeCreateResults(
  results: HookOutsideReplResult[],
): string {
  const failures = results.filter(result => !result.succeeded)
  if (failures.length > 0) {
    const details = failures.map(result => {
      const output = lastNonEmptyLine(result.output) || 'no output'
      return `${result.command}: ${output.slice(0, MAX_CREATE_DIAGNOSTIC_LENGTH)}`
    })
    throw new Error(
      `WorktreeCreate hook failed: ${details.join('; ').slice(0, MAX_CREATE_DIAGNOSTIC_LENGTH)}`,
    )
  }

  for (const result of results) {
    const path = lastNonEmptyLine(result.output)
    if (path) return path
  }
  throw new Error(
    'WorktreeCreate hook failed: hook succeeded but returned no worktree path ' +
      '(command: echo the path to stdout; http/callback: return hookSpecificOutput.worktreePath)',
  )
}

function hasDotSegment(path: string): boolean {
  return path.split(/[\\/]/).some(segment => segment === '.' || segment === '..')
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

async function rejectBoundarySymlinks(
  candidate: string,
  boundaryRoot: string,
): Promise<void> {
  if (!isWithin(boundaryRoot, candidate)) return
  const rel = relative(boundaryRoot, candidate)
  let current = boundaryRoot
  for (const component of rel.split(sep).filter(Boolean)) {
    current = join(current, component)
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      throw new Error(
        `Cannot use the WorktreeCreate hook's worktree: ${current} could not be verified (${error instanceof Error ? error.message : String(error)})`,
      )
    }
    if (info.isSymbolicLink()) {
      throw new Error(
        `Cannot use the WorktreeCreate hook's worktree: ${current} is a symlink within the launch boundary`,
      )
    }
  }
}

/**
 * Validate the directory emitted by a trusted WorktreeCreate hook. Validation
 * never removes or rewrites the emitted path.
 */
export async function validateWorktreeHookPath(
  raw: string,
  options: { cwd: string; boundary: WorktreeHookPathBoundary },
): Promise<string> {
  if (isAbsolute(raw) && hasDotSegment(raw)) {
    throw new Error(
      `Cannot use the WorktreeCreate hook's worktree: the hook emitted a path with dot segments (${raw})`,
    )
  }
  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(options.cwd, raw)
  let info
  try {
    info = await stat(candidate)
  } catch {
    throw new Error(
      `WorktreeCreate hook returned a path that is not a directory: ${candidate}`,
    )
  }
  if (!info.isDirectory()) {
    throw new Error(
      `WorktreeCreate hook returned a path that is not a directory: ${candidate}`,
    )
  }

  const boundaryRoot = resolve(
    options.boundary.kind === 'git'
      ? options.boundary.repoRoot
      : options.boundary.baseCwd,
  )
  const [canonical, canonicalBoundary] = await Promise.all([
    realpath(candidate),
    realpath(boundaryRoot),
  ])
  await rejectBoundarySymlinks(candidate, canonicalBoundary)
  // Also handle a launch root spelled through a symlink without skipping the
  // ancestry screen for the caller's original lexical path.
  if (canonicalBoundary !== boundaryRoot) {
    await rejectBoundarySymlinks(candidate, boundaryRoot)
  }
  return canonical
}
