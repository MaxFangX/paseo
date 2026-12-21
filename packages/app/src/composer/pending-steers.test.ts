// PATCH(steer-delivery): fork-only test.
import { afterEach, beforeEach, expect, test } from "vitest";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import { useSessionStore } from "@/stores/session-store";
import { createUserMessage } from "@/types/stream";
import {
  createSteerAwareSubmissionWriter,
  getPendingSteers,
  observeSteerStreamEvent,
} from "./pending-steers";

const SERVER = "srv_pending_steers";
const AGENT = "agent-1";

/** `turnId` null sends outside an open turn. */
function send(clientMessageId: string, turnId: string | null = "turn-1") {
  const writer = createSteerAwareSubmissionWriter(SERVER);
  writer.begin(
    AGENT,
    createUserMessage({
      clientMessageId,
      text: clientMessageId,
      timestamp: new Date(),
      turnId: turnId ?? undefined,
    }),
  );
  return writer;
}

function observe(event: AgentStreamEventPayload): void {
  observeSteerStreamEvent(SERVER, AGENT, event);
}

function rowArrives(clientMessageId: string): void {
  observe({
    type: "timeline",
    provider: "claude",
    turnId: "turn-1",
    item: { type: "user_message", text: clientMessageId, clientMessageId },
  });
}

function pendingIds(): string[] {
  return getPendingSteers(SERVER, AGENT).map((steer) => steer.clientMessageId);
}

function transcriptClientIds(): string[] {
  const session = useSessionStore.getState().sessions[SERVER];
  return [
    ...(session?.agentStreamTail.get(AGENT) ?? []),
    ...(session?.agentStreamHead.get(AGENT) ?? []),
  ].flatMap((item) =>
    item.kind === "user_message" && item.clientMessageId ? [item.clientMessageId] : [],
  );
}

beforeEach(() => {
  useSessionStore.getState().initializeSession(SERVER, null, 1);
});

afterEach(() => {
  observe({ type: "turn_canceled", provider: "claude", turnId: "turn-1", reason: "Interrupted" });
  useSessionStore.getState().clearSession(SERVER);
});

test("a steer into an open turn waits outside the transcript until its row arrives", () => {
  send("steer-a");
  expect(transcriptClientIds()).toEqual([]);
  expect(pendingIds()).toEqual(["steer-a"]);

  rowArrives("steer-a");

  expect(pendingIds()).toEqual([]);
});

test("a send outside an open turn goes to the transcript as before", () => {
  send("regular", null);

  expect(transcriptClientIds()).toEqual(["regular"]);
  expect(pendingIds()).toEqual([]);
});

test("a canceled turn read none of the steers still waiting", () => {
  send("steer-a");
  send("steer-b");
  rowArrives("steer-a");

  observe({
    type: "turn_canceled",
    provider: "claude",
    turnId: "turn-1",
    reason: "Interrupted",
    withdrawnSteerClientMessageIds: ["steer-b"],
  });

  expect(pendingIds()).toEqual([]);
  expect(transcriptClientIds()).toEqual([]);
});

test("a steer whose send failed is dropped", () => {
  const writer = send("steer-a");

  expect(writer.reject(AGENT, "steer-a")).toBe("rejected");
  expect(pendingIds()).toEqual([]);
});
