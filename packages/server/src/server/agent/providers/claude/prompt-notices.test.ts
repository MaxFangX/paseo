// PATCH(neutral-interrupt): fork-only test.
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, test } from "vitest";

import { extractUserMessageText } from "./agent.js";
import { INTERRUPT_NOTICE, prependInterruptNotice } from "./prompt-notices.js";

describe("interrupt notice", () => {
  test("leads the prompt and is hidden when its transcript replays", () => {
    const message: SDKUserMessage = {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "second prompt" }] },
      parent_tool_use_id: null,
      session_id: "session-1",
    };

    prependInterruptNotice(message);

    expect(message.message.content).toEqual([
      { type: "text", text: INTERRUPT_NOTICE },
      { type: "text", text: "second prompt" },
    ]);
    expect(extractUserMessageText(message.message.content)).toBe("second prompt");
  });
});
