// PATCH(neutral-interrupt): fork-only test.
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, test } from "vitest";

import { extractUserMessageText } from "./agent.js";
import { INTERRUPT_NOTICE, prependNotice, ResumableTaskNotice } from "./prompt-notices.js";

function userMessage(text: string): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    session_id: "session-1",
  };
}

describe("interrupt notice", () => {
  test("leads the prompt and is hidden when its transcript replays", () => {
    const message = userMessage("second prompt");

    prependNotice(message, INTERRUPT_NOTICE);

    expect(message.message.content).toEqual([
      { type: "text", text: INTERRUPT_NOTICE },
      { type: "text", text: "second prompt" },
    ]);
    expect(extractUserMessageText(message.message.content)).toBe("second prompt");
  });
});

// PATCH(claude-resumable-stop)
describe("resumable Task agents notice", () => {
  test("names each retired Task agent once and is hidden when its transcript replays", () => {
    const notice = new ResumableTaskNotice();
    notice.add([{ taskId: "a1", description: "Build the ledger" }]);
    notice.add([
      { taskId: "a1", description: "Build the ledger" },
      { taskId: "a2", description: undefined },
    ]);
    const message = userMessage("continue please");

    const text = notice.take();
    if (!text) throw new Error("Expected a notice");
    prependNotice(message, text);

    expect(text).toMatch(/\n- a1: Build the ledger\n- a2\n<\/paseo-system>$/);
    expect(notice.take()).toBeNull();
    expect(extractUserMessageText(message.message.content)).toBe("continue please");
  });

  test("survives a round trip through persistence metadata", () => {
    const stopped = new ResumableTaskNotice();
    expect(stopped.toMetadata()).toEqual({ claudeResumableTasks: undefined });
    stopped.add([{ taskId: "a1", description: "Build the ledger" }]);

    const reopened = new ResumableTaskNotice();
    reopened.restore([...(stopped.toMetadata().claudeResumableTasks ?? []), { taskId: 7 }]);

    expect(reopened.take()).toBe(stopped.take());
  });
});
