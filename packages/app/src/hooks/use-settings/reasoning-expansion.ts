// PATCH(expand-latest-reasoning): fork-only module.
//
// Which thinking blocks start expanded: every turn, the latest turn only, or never. Upstream's
// `autoExpandReasoning` boolean stays and keeps its meaning, that thoughts stand alone rather than
// inside tool call groups. It is on for every choice but "never", so upstream's on and off are
// "always" and "never", and "latestTurn" is on with older turns' thoughts starting collapsed
// (agent-stream/latest-turn-reasoning.ts).
import { z } from "zod";

export const REASONING_EXPANSIONS = ["always", "latestTurn", "never"] as const;
export type ReasoningExpansion = (typeof REASONING_EXPANSIONS)[number];

/** Absent or invalid falls back to upstream's boolean. */
export const StoredReasoningExpansionSchema = z
  .enum(REASONING_EXPANSIONS)
  .optional()
  .catch(undefined);

export interface ReasoningExpansionSettings {
  reasoningExpansion: ReasoningExpansion;
  autoExpandReasoning: boolean;
}

/** The settings for a choice, with upstream's boolean in step. */
export function reasoningExpansionSettings(
  reasoningExpansion: ReasoningExpansion,
): ReasoningExpansionSettings {
  return { reasoningExpansion, autoExpandReasoning: reasoningExpansion !== "never" };
}

/** A stored choice wins; without one, upstream's boolean maps on to "always" and off to "never". */
export function resolveStoredReasoningExpansion(stored: {
  autoExpandReasoning: boolean;
  reasoningExpansion?: ReasoningExpansion;
}): ReasoningExpansionSettings {
  return reasoningExpansionSettings(
    stored.reasoningExpansion ?? (stored.autoExpandReasoning ? "always" : "never"),
  );
}
