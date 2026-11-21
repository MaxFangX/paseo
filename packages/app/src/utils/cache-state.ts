import { formatTokenCount } from "@/components/context-window-meter.utils";
import type { Agent } from "@/stores/session-store";

// PATCH(cache-state): Claude's prompt cache expires an hour after an agent's last request. The
// next request then re-writes the agent's whole context at the cache-write price, which is worth
// showing before someone wakes a cold agent with a large context. The cache was last written when
// the provider last answered (`lastResponseAt`), not when a turn last ended: Claude Code ends a
// turn refused for a usage limit though nothing reached the model.

export const CACHE_TTL_MS = 60 * 60_000;
export const LARGE_CONTEXT_TOKENS = 150_000;

export type CacheState = { kind: "warm"; minutesLeft: number } | { kind: "cold" };

export interface CacheStateInput {
  provider: string;
  status: string;
  /** ISO time; unknown when absent, as from a daemon too old to send it. */
  lastCacheWriteAt: string | null | undefined;
  usedTokens: number | null | undefined;
}

/** The last answer, or the last turn's end from a daemon that does not send it. */
export function lastCacheWriteAt(
  agent: Pick<Agent, "lastResponseAt" | "lastTurnEndedAt">,
): string | null | undefined {
  return agent.lastResponseAt ?? agent.lastTurnEndedAt;
}

export function cacheStateInput(agent: Agent): CacheStateInput {
  return {
    provider: agent.provider,
    status: agent.status,
    lastCacheWriteAt: lastCacheWriteAt(agent),
    usedTokens: agent.lastUsage?.contextWindowUsedTokens,
  };
}

/** Null for agents without a prompt cache to track, or whose last cache write is unknown. */
export function deriveCacheState(input: CacheStateInput, now: number): CacheState | null {
  const writtenAt = Date.parse(input.lastCacheWriteAt ?? "");
  if (input.provider !== "claude" || Number.isNaN(writtenAt)) return null;
  if (input.status === "running") return { kind: "warm", minutesLeft: CACHE_TTL_MS / 60_000 };
  // A clock read before the write counts as no time elapsed.
  const msLeft = CACHE_TTL_MS - Math.max(0, now - writtenAt);
  return msLeft > 0 ? { kind: "warm", minutesLeft: Math.ceil(msLeft / 60_000) } : { kind: "cold" };
}

/** Cold and over this is the wake-up that costs. */
export function isLargeContext(usedTokens: number | null | undefined): usedTokens is number {
  return (usedTokens ?? 0) > LARGE_CONTEXT_TOKENS;
}

/** E.g. "412k · 38m" or "412k · cold"; the size is left out when usage is unknown. */
export function formatCacheStateLabel(state: CacheState, usedTokens: number | null | undefined) {
  const cache = state.kind === "warm" ? `${state.minutesLeft}m` : "cold";
  return typeof usedTokens === "number" ? `${formatTokenCount(usedTokens)} · ${cache}` : cache;
}

/**
 * For a row that already shows how long ago its agent was active, where a second count of minutes
 * reads as a mistake: the size alone while warm, e.g. "412k". Null with nothing to show.
 */
export function formatBriefCacheStateLabel(
  state: CacheState,
  usedTokens: number | null | undefined,
): string | null {
  if (state.kind === "cold") return formatCacheStateLabel(state, usedTokens);
  return typeof usedTokens === "number" ? formatTokenCount(usedTokens) : null;
}
