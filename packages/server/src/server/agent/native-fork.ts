// PATCH(native-fork): fork-only module.
//
// Forks an agent at a completed turn by copying the provider's own session (Claude transcript,
// Codex thread) and registering the copy as a new agent under the source's config. Unlike the
// fork-context attachment, the copy keeps every tool result and thinking block. Sources that
// cannot be forked this way resolve to null, so the app falls back to the attachment.
//
// The new agent's history is the provider's: it has none of its own, so registering it imports
// the copy's, as for any resumed session. The source's daemon-owned rows are not copied.
import type { Logger } from "pino";
import type {
  AgentForkNativeRequestMessage,
  AgentForkNativeResponseMessage,
  AgentSnapshotPayload,
} from "@getpaseo/protocol/messages";

import { ensureAgentLoaded, type AgentLoaderManager } from "./agent-loading.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import type { AgentStorage } from "./agent-storage.js";
import type { AgentTimelineFetchResult, AgentTimelineRow } from "./agent-timeline-store-types.js";
import { projectTimelineRows } from "./timeline-projection.js";
import type { AgentUpdatesService } from "../session/agent-updates/agent-updates-service.js";

export type NativeForkAgentManager = AgentLoaderManager &
  Pick<AgentManager, "fetchTimeline" | "hasInFlightRun">;

export interface NativeForkDeps {
  agentManager: NativeForkAgentManager;
  agentStorage: AgentStorage;
  agentUpdates: Pick<AgentUpdatesService, "forwardLiveAgent">;
  logger: Logger;
  /** The timeline's epoch as the requesting client sees it, which its cursors carry. */
  timelineEpoch: (timeline: Pick<AgentTimelineFetchResult, "epoch" | "retirementCount">) => string;
}

export type NativeForkBoundary = Pick<
  AgentForkNativeRequestMessage,
  "boundaryCursor" | "boundaryMessageId"
>;

/**
 * Provider id of the user message that opened the turn ending at `boundary`, an assistant row.
 * The boundary resolves as the fork-context attachment's does (activity-curator.ts).
 */
export function resolveForkTurnUserMessageId(input: {
  rows: readonly AgentTimelineRow[];
  timelineEpoch: string;
  boundary: NativeForkBoundary;
}): string {
  const { timelineEpoch, boundary } = input;
  const rows = projectTimelineRows({ rows: input.rows, mode: "projected" });
  const cursor = boundary.boundaryCursor;
  if (cursor && cursor.epoch !== timelineEpoch) {
    throw new Error("Selected timeline position is no longer available.");
  }
  const boundaryRow = cursor
    ? rows.find((row) => row.seqEnd === cursor.seq)
    : rows.findLast(
        (row) =>
          row.item.type === "assistant_message" &&
          row.item.messageId === boundary.boundaryMessageId,
      );
  if (!boundaryRow) {
    throw new Error(
      cursor
        ? "Selected timeline position is no longer available."
        : "Selected assistant message is no longer available.",
    );
  }

  const userRow = rows.findLast(
    (row) => row.seqEnd <= boundaryRow.seqEnd && row.item.type === "user_message",
  );
  if (!userRow || userRow.item.type !== "user_message") {
    throw new Error("No user message precedes the selected fork point.");
  }
  // A prompt submitted through Paseo keeps its client id until the provider echoes it.
  const { item, providerMessageId } = userRow;
  const submittedLocally = item.messageId !== undefined && item.messageId === item.clientMessageId;
  const userMessageId = providerMessageId ?? (submittedLocally ? undefined : item.messageId);
  if (!userMessageId) {
    throw new Error("Cannot fork before the provider acknowledges the submitted prompt");
  }
  return userMessageId;
}

/** The forked agent, or null when this source cannot be forked natively. */
export async function forkAgentNatively(input: {
  agentId: string;
  boundary: NativeForkBoundary;
  deps: NativeForkDeps;
}): Promise<ManagedAgent | null> {
  const { agentId, boundary, deps } = input;
  if (!boundary.boundaryCursor && !boundary.boundaryMessageId) {
    return null;
  }
  const agent = await ensureAgentLoaded(agentId, deps);
  if (
    agent.lifecycle === "closed" ||
    !agent.session.forkConversation ||
    deps.agentManager.hasInFlightRun(agentId)
  ) {
    return null;
  }

  const timeline = await deps.agentManager.fetchTimeline(agentId, { direction: "tail", limit: 0 });
  const userMessageId = resolveForkTurnUserMessageId({
    rows: timeline.rows,
    timelineEpoch: deps.timelineEpoch(timeline),
    boundary,
  });
  deps.logger.info({ agentId, provider: agent.provider, userMessageId }, "agent.fork_native.start");
  const handle = await agent.session.forkConversation({ userMessageId });

  // The handle's metadata holds the source config, so resuming the copy under it, rather than
  // importing it as an outside session (importProviderSession), keeps the source's model, mode,
  // and thinking setting.
  const snapshot = await deps.agentManager.resumeAgentFromPersistence(
    handle,
    undefined,
    undefined,
    { workspaceId: agent.workspaceId },
  );
  await deps.agentUpdates.forwardLiveAgent(snapshot);
  deps.logger.info(
    { agentId, provider: agent.provider, forkedAgentId: snapshot.id },
    "agent.fork_native.complete",
  );
  return snapshot;
}

export async function buildAgentForkNativeResponse(
  deps: NativeForkDeps & {
    buildAgentPayload: (agent: ManagedAgent) => Promise<AgentSnapshotPayload>;
  },
  msg: AgentForkNativeRequestMessage,
): Promise<AgentForkNativeResponseMessage["payload"]> {
  const { agentId, requestId } = msg;
  try {
    const snapshot = await forkAgentNatively({ agentId, boundary: msg, deps });
    const agent = snapshot ? await deps.buildAgentPayload(snapshot) : null;
    return { requestId, agentId, agent, error: null };
  } catch (error) {
    deps.logger.error({ err: error, agentId }, "Failed to handle agent.fork_native.request");
    const message = error instanceof Error ? error.message : String(error);
    return { requestId, agentId, agent: null, error: message };
  }
}
