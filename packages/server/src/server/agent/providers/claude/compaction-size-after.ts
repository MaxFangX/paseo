// PATCH(compaction-size-after): fork-only.

/** A compaction row's size after compacting, where Claude's compact metadata says. */
export function compactionSizeAfter(metadata: { postTokens?: number } | null): {
  postTokens?: number;
} {
  return metadata?.postTokens === undefined ? {} : { postTokens: metadata.postTokens };
}
