import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Minutes after a turn ends. At or past 60 nothing is compacted. */
const idleMinutes = z.number().int().min(1).default(50);
/** An agent is compacted only when its context is larger than this. */
const thresholdTokens = z.number().int().min(0).default(150_000);

export const idleCompactionSettings = defineSettings({
  id: "idle-compaction",
  scope: "host",
  version: 1,
  schema: z.object({
    // Claude's settings stay at the top level, where documents saved before Codex keep them.
    enabled: z.boolean().default(true),
    idleMinutes,
    thresholdTokens,
    // Off until turned on, wherever Claude's is on.
    codex: z
      .object({ enabled: z.boolean().default(false), idleMinutes, thresholdTokens })
      .prefault({}),
  }),
});

export type IdleCompactionSettings = z.infer<typeof idleCompactionSettings.schema>;
/** One provider's settings. */
export type ProviderSettings = IdleCompactionSettings["codex"];
