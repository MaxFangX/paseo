// PATCH(native-fork): fork-only module.
//
// A fork draft's chat-history attachment names the turn it was cut from. Sending that source
// with the create request lets the daemon fork the provider session itself into the new
// agent, keeping every tool result; a daemon that cannot creates the agent from the
// attachment as before. A turn without a message id (one that failed) stays on the attachment.
//
// An attachment with no boundary at all was cut from a running turn. Its source is the agent as
// it stands when the request arrives, so the fork also holds what the agent did in the meantime.
import type { AgentForkSource } from "@getpaseo/protocol/messages";
import type { ChatHistoryContextAttachment, ComposerAttachment } from "@/attachments/types";
import { selectHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";

export function resolveAgentForkSource(input: {
  serverId: string;
  attachments: readonly ComposerAttachment[];
}): AgentForkSource | undefined {
  const hostForksInFlight = selectHostFeature(
    useSessionStore.getState(),
    input.serverId,
    "agentForkInFlight",
  );
  return agentForkSource({ ...input, hostForksInFlight });
}

export function agentForkSource(input: {
  serverId: string;
  attachments: readonly ComposerAttachment[];
  /** The host accepts a source that names no turn. */
  hostForksInFlight: boolean;
}): AgentForkSource | undefined {
  const source = input.attachments.find(
    (attachment): attachment is ChatHistoryContextAttachment => attachment.kind === "chat_history",
  )?.source;
  if (!source || source.serverId !== input.serverId) {
    return undefined;
  }
  if (source.boundaryMessageId) {
    return { agentId: source.agentId, boundaryMessageId: source.boundaryMessageId };
  }
  const cutFromRunningTurn = !source.boundaryCursor;
  return cutFromRunningTurn && input.hostForksInFlight ? { agentId: source.agentId } : undefined;
}
