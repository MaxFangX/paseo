// PATCH(steer-delivery): fork-only module.
//
// A steer joins the running turn, but the agent reads it only at its next step, and an interrupt
// before then withdraws it unread. So a steer sent into an open turn stays out of the transcript
// while it waits: the composer shows it above the queue track, and its transcript row arrives
// when the agent reads it, at that point in the conversation. A canceled turn read none of the
// steers still waiting; the host puts the composer's back in the agent's queue
// (packages/server/src/server/agent/steer-delivery.ts). Providers that record a steer's row on
// acceptance resolve it here at once.
import { create } from "zustand";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import type { MessageSubmissionWriter } from "@/composer/actions";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";

export interface PendingSteer {
  clientMessageId: string;
  text: string;
}

interface PendingSteerState {
  /** Unread steers per `serverId:agentId`, in send order. */
  steers: ReadonlyMap<string, readonly PendingSteer[]>;
}

const EMPTY_STEERS: readonly PendingSteer[] = [];
const usePendingSteerStore = create<PendingSteerState>(() => ({ steers: new Map() }));

function agentKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

function updateSteers(
  key: string,
  change: (steers: readonly PendingSteer[]) => readonly PendingSteer[],
): void {
  usePendingSteerStore.setState((state) => {
    const current = state.steers.get(key) ?? EMPTY_STEERS;
    const next = change(current);
    if (next === current) return state;
    const steers = new Map(state.steers);
    if (next.length === 0) steers.delete(key);
    else steers.set(key, next);
    return { steers };
  });
}

/** Removes a steer; returns whether it was waiting. */
function takeSteer(key: string, clientMessageId: string): boolean {
  const steers = usePendingSteerStore.getState().steers.get(key) ?? EMPTY_STEERS;
  if (!steers.some((steer) => steer.clientMessageId === clientMessageId)) return false;
  updateSteers(key, (current) =>
    current.filter((steer) => steer.clientMessageId !== clientMessageId),
  );
  return true;
}

export function usePendingSteers(serverId: string, agentId: string): readonly PendingSteer[] {
  return usePendingSteerStore(
    (state) => state.steers.get(agentKey(serverId, agentId)) ?? EMPTY_STEERS,
  );
}

export function getPendingSteers(serverId: string, agentId: string): readonly PendingSteer[] {
  return usePendingSteerStore.getState().steers.get(agentKey(serverId, agentId)) ?? EMPTY_STEERS;
}

/** The composer's submission writer, except that a steer into an open turn waits here. */
export function createSteerAwareSubmissionWriter(serverId: string): MessageSubmissionWriter {
  const regular = createMessageSubmissionWriter(serverId);
  let steerId: string | null = null;
  return {
    begin: (agentId, message, options) => {
      // Only a steer into an open turn carries a turn id before the host assigns one.
      if (!message.turnId || !message.clientMessageId) {
        regular.begin(agentId, message, options);
        return;
      }
      const { clientMessageId, text } = message;
      steerId = clientMessageId;
      updateSteers(agentKey(serverId, agentId), (steers) => [...steers, { clientMessageId, text }]);
    },
    accept: (agentId, clientMessageId) => {
      if (clientMessageId !== steerId) regular.accept(agentId, clientMessageId);
    },
    reject: (agentId, clientMessageId) => {
      if (clientMessageId !== steerId) return regular.reject(agentId, clientMessageId);
      return takeSteer(agentKey(serverId, agentId), clientMessageId) ? "rejected" : "accepted";
    },
  };
}

/** Resolves a steer whose row arrived; a canceled turn read none of the steers still waiting. */
export function observeSteerStreamEvent(
  serverId: string,
  agentId: string,
  event: AgentStreamEventPayload,
): void {
  const key = agentKey(serverId, agentId);
  if (!usePendingSteerStore.getState().steers.has(key)) return;
  if (event.type === "timeline" && event.item.type === "user_message") {
    if (event.item.clientMessageId) takeSteer(key, event.item.clientMessageId);
    return;
  }
  if (event.type === "turn_canceled") updateSteers(key, () => EMPTY_STEERS);
}
