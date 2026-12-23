// PATCH(deferred-provider-switch): fork-only module.
//
// A deferred provider switch waits on an agent for its next message, which then moves the agent
// to the new provider as a provider switch does: same id, same history, and the message becomes
// the first turn there. Setting one loads nothing. It lives in the agent's metadata under
// `DEFERRED_PROVIDER_SWITCH_KEY`, so it persists on closed agents and reaches every client with the
// agent. This is the one metadata key the daemon reads.
import { z } from "zod";
import { AgentProviderSchema } from "./provider-manifest.js";

export const DEFERRED_PROVIDER_SWITCH_KEY = "paseo.deferredProviderSwitch";

/** Where the agent goes. Mirrors `QueuedProviderSwitchSchema`, which this module can't import. */
export const DeferredProviderSwitchTargetSchema = z.object({
  provider: AgentProviderSchema,
  model: z.string().nullable().optional(),
  modeId: z.string().nullable().optional(),
  thinkingOptionId: z.string().nullable().optional(),
  providerOptions: z.record(z.string(), z.unknown()).optional(),
});
export type DeferredProviderSwitchTarget = z.infer<typeof DeferredProviderSwitchTargetSchema>;

export const DeferredProviderSwitchSchema = DeferredProviderSwitchTargetSchema.extend({
  requestedAt: z.string(),
  /** The switch failed before the agent moved. It is not retried until it is set again. */
  failure: z.object({ message: z.string(), at: z.string() }).optional(),
});
export type DeferredProviderSwitch = z.infer<typeof DeferredProviderSwitchSchema>;

/** The agent's deferred switch, or null when it has none or the value is malformed. */
export function readDeferredProviderSwitch(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): DeferredProviderSwitch | null {
  const parsed = DeferredProviderSwitchSchema.safeParse(metadata?.[DEFERRED_PROVIDER_SWITCH_KEY]);
  return parsed.success ? parsed.data : null;
}

/** Set a deferred switch on each agent, or clear it with a null `target`. */
export const AgentProviderSetDeferredSwitchRequestMessageSchema = z.object({
  type: z.literal("agent.provider.set_deferred_switch.request"),
  requestId: z.string(),
  /** Full ids, unique prefixes or exact titles, resolved by the daemon. */
  agentIds: z.array(z.string()),
  target: DeferredProviderSwitchTargetSchema.nullable(),
});
export type AgentProviderSetDeferredSwitchRequestMessage = z.infer<
  typeof AgentProviderSetDeferredSwitchRequestMessageSchema
>;

/** One result per requested agent, in request order. `error` fails the whole request. */
export const AgentProviderSetDeferredSwitchResponseMessageSchema = z.object({
  type: z.literal("agent.provider.set_deferred_switch.response"),
  payload: z.object({
    requestId: z.string(),
    results: z.array(
      z.object({
        agentId: z.string(),
        deferredSwitch: DeferredProviderSwitchSchema.nullable(),
        error: z.string().nullable(),
      }),
    ),
    error: z.string().nullable(),
  }),
});
export type AgentProviderSetDeferredSwitchResponseMessage = z.infer<
  typeof AgentProviderSetDeferredSwitchResponseMessageSchema
>;
