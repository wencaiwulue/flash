import { isAbsolute } from 'node:path'
import type { HookOutsideReplResult } from '../hooks.js'

export type WatchPathsUpdate =
  | { kind: 'unchanged' }
  | { kind: 'replace'; paths: string[] }

export function reduceWatchPaths(
  results: readonly HookOutsideReplResult[],
): WatchPathsUpdate {
  if (!results.some(result => result.watchPaths !== undefined)) {
    return { kind: 'unchanged' }
  }
  const paths = results.flatMap(result => result.watchPaths ?? [])
  return {
    kind: 'replace',
    paths: [...new Set(paths.filter(isAbsolute))].sort(),
  }
}
