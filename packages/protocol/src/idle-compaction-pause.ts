// PATCH(idle-compaction-pause)
import { z } from "zod";

const fields = {
  requestId: z.string(),
  agentId: z.string(),
  paused: z.boolean(),
};

export const AgentIdleCompactionSetPausedRequestSchema = z.object({
  type: z.literal("agent.idle_compaction.set_paused.request"),
  ...fields,
});

export const AgentIdleCompactionSetPausedResponseSchema = z.object({
  type: z.literal("agent.idle_compaction.set_paused.response"),
  payload: z.object({ ...fields, error: z.string().nullable() }),
});
