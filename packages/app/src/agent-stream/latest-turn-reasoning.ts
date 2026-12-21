// PATCH(expand-latest-reasoning): fork-only module.
//
// With reasoning expansion on "latestTurn", the latest turn's thoughts start expanded and older
// turns' thoughts start collapsed. Every thought stands alone either way, so history never
// regroups when a turn starts. This tells the agent's tool call expansion store which turn is the
// latest (tool-calls/latest-turn-defaults.ts).
import { useLayoutEffect, useMemo } from "react";
import type { ReasoningExpansion } from "@/hooks/use-settings/reasoning-expansion";
import type { ToolCallExpansion } from "@/tool-calls/expansion";
import type { StreamItem } from "@/types/stream";
import { continuesTurn } from "./turn-membership";

/** Ids of the latest turn's items. Scans back from the end, so cost tracks that turn alone. */
export function resolveLatestTurnItemIds(
  tail: readonly StreamItem[],
  head: readonly StreamItem[],
): ReadonlySet<string> {
  const at = (index: number) => (index < tail.length ? tail[index] : head[index - tail.length]);
  const ids = new Set<string>();
  for (let index = tail.length + head.length - 1; index >= 0; index -= 1) {
    const item = at(index);
    if (!item) break;
    ids.add(item.id);
    if (!continuesTurn(at(index - 1) ?? null, item)) break;
  }
  return ids;
}

/** Keeps the store's latest turn in step with the timeline before the rows paint. */
export function useLatestTurnReasoning(input: {
  expansion: ToolCallExpansion;
  reasoningExpansion: ReasoningExpansion;
  tail: readonly StreamItem[];
  head: readonly StreamItem[];
}): void {
  const { expansion, reasoningExpansion, tail, head } = input;
  const latestTurn = useMemo(
    () => (reasoningExpansion === "latestTurn" ? resolveLatestTurnItemIds(tail, head) : null),
    [reasoningExpansion, tail, head],
  );
  useLayoutEffect(() => {
    expansion.setLatestTurn(latestTurn);
  }, [expansion, latestTurn]);
}
