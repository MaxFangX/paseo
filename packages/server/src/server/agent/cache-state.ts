import { z } from "zod";
import type { AgentUsage } from "./agent-sdk-types.js";
import type { StoredAgentRecord } from "./agent-storage.js";

// PATCH(cache-state): Claude's prompt cache expires an hour after an agent's last request, and the
// next request re-writes the agent's whole context at the cache-write price. The last time the
// provider answered a request is when the agent last wrote the cache, so clients can tell a warm
// agent from a cold one. A turn's end is not: Claude Code ends a turn refused for a usage limit
// though nothing reached the model. Its last usage is stored too: the context does not change
// between turns, and most agents are cold right after a daemon restart, when they would otherwise
// have no size to show.

/** An agent's last usage, as stored with its record. */
export const STORED_USAGE_SCHEMA: z.ZodType<AgentUsage> = z.object({
  inputTokens: z.number().optional(),
  cachedInputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  totalCostUsd: z.number().optional(),
  contextWindowMaxTokens: z.number().optional(),
  contextWindowUsedTokens: z.number().optional(),
});

/** Set on a ManagedAgent when a live turn ends; absent until the agent's first turn ends. */
export interface TurnEndState {
  lastTurnEndedAt?: Date | null;
}

/**
 * Set on a ManagedAgent when its provider reports usage that counts tokens, which only a request
 * the model answered has; absent until then, and for providers that report no usage.
 */
export interface ResponseState {
  lastResponseAt?: Date | null;
}

export function noteTurnEnd(agent: TurnEndState): void {
  agent.lastTurnEndedAt = new Date();
}

/**
 * Stamps a live `usage_updated` event that counts tokens. Claude Code reports a request refused for
 * a usage limit with zero usage, and an event replayed from history answered nothing now.
 */
export function noteResponse(
  agent: ResponseState,
  usage: AgentUsage,
  options: { fromHistory?: boolean } | undefined,
): void {
  if (!options?.fromHistory && usageCountsTokens(usage)) agent.lastResponseAt = new Date();
}

export function usageCountsTokens(usage: AgentUsage): boolean {
  const { inputTokens, cachedInputTokens, outputTokens, contextWindowUsedTokens } = usage;
  return [inputTokens, cachedInputTokens, outputTokens, contextWindowUsedTokens].some(
    (tokens) => (tokens ?? 0) > 0,
  );
}

/** When the agent last wrote its prompt cache, as far as known. */
export function lastCacheWriteAt(agent: TurnEndState & ResponseState): Date | null {
  return agent.lastResponseAt ?? agent.lastTurnEndedAt ?? null;
}

export function restoredLastTurnEndedAt(options: TurnEndState | undefined): Date | null {
  return options?.lastTurnEndedAt ?? null;
}

export function restoredLastResponseAt(options: ResponseState | undefined): Date | null {
  return options?.lastResponseAt ?? null;
}

export function storedLastTurnEndedAt(record: StoredAgentRecord | null): Date | null {
  return record?.lastTurnEndedAt ? new Date(record.lastTurnEndedAt) : null;
}

export function storedLastResponseAt(record: StoredAgentRecord | null): Date | null {
  return record?.lastResponseAt ? new Date(record.lastResponseAt) : null;
}

export function storedLastUsage(record: StoredAgentRecord | null): AgentUsage | undefined {
  return record?.lastUsage;
}

/** Undefined, rather than null, when unknown: records and snapshots omit the field. */
export function lastTurnEndedAtIso(agent: TurnEndState): string | undefined {
  return agent.lastTurnEndedAt?.toISOString();
}

/** Undefined, rather than null, when unknown, as {@link lastTurnEndedAtIso}. */
export function lastResponseAtIso(agent: ResponseState): string | undefined {
  return agent.lastResponseAt?.toISOString();
}
