let addDirConversationGeneration = 1

export function getAddDirGeneration(_owner: AbortController): number {
  return addDirConversationGeneration
}

export function isCurrentAddDirOwner(
  owner: AbortController,
  generation: number,
): boolean {
  return !owner.signal.aborted && addDirConversationGeneration === generation
}

export function invalidateAddDirOwner(_owner: AbortController): void {
  addDirConversationGeneration++
}
