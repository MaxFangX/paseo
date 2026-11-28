// PATCH(native-fork): fork-only module.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";

import type { AgentTimelineItem } from "../../agent-sdk-types.js";
import { cancelUnansweredToolCalls, forkClaudeConversation } from "./native-fork.js";
import { claudeProjectDir } from "./project-dir.js";
import { FakeClaudeSdk } from "./test-rewind-claude-sdk.js";

const TURN_ANCHORS = [
  { userMessageId: "user-1", assistantMessageId: "assistant-1" },
  { userMessageId: "user-2", assistantMessageId: null },
];

describe("forkClaudeConversation", () => {
  test("forks through the target turn's reply and returns the new session", async () => {
    const sdk = new FakeClaudeSdk();
    sdk.setNextSessionId("forked-session-7");

    await expect(
      forkClaudeConversation({
        sdk,
        sessionId: "session-1",
        transcriptPath: "/claude/projects/repo/session-1.jsonl",
        turnAnchors: TURN_ANCHORS,
        userMessageId: "user-1",
      }),
    ).resolves.toEqual({ sessionId: "forked-session-7" });
    expect(sdk.recordedForks).toEqual([{ upToMessageId: "assistant-1" }]);
  });

  test("copies the whole transcript when no turn is named", async () => {
    const sdk = new FakeClaudeSdk();

    await forkClaudeConversation({
      sdk,
      sessionId: "session-1",
      transcriptPath: "/claude/projects/repo/session-1.jsonl",
      turnAnchors: TURN_ANCHORS,
    });
    expect(sdk.recordedForks).toEqual([{ upToMessageId: undefined }]);
  });

  test("moves the fork's transcript into the directory it works in", async () => {
    const configDir = mkdtempSync(path.join(tmpdir(), "claude-fork-move-"));
    onTestFinished(() => rmSync(configDir, { recursive: true, force: true }));
    const fromDir = await claudeProjectDir("/tmp/fork-source", { configDir });
    mkdirSync(fromDir, { recursive: true });
    // The SDK writes the fork beside the source transcript.
    writeFileSync(path.join(fromDir, "fork-1.jsonl"), '{"type":"user"}\n');
    const sdk = new FakeClaudeSdk();
    sdk.setNextSessionId("fork-1");

    await forkClaudeConversation({
      sdk,
      sessionId: "session-1",
      transcriptPath: path.join(fromDir, "session-1.jsonl"),
      turnAnchors: TURN_ANCHORS,
      userMessageId: "user-1",
      move: { fromDir, toCwd: "/tmp/fork-target", configDir },
    });

    const toDir = await claudeProjectDir("/tmp/fork-target", { configDir });
    expect(existsSync(path.join(toDir, "fork-1.jsonl"))).toBe(true);
    expect(existsSync(path.join(fromDir, "fork-1.jsonl"))).toBe(false);
  });

  test("refuses a turn that produced no response", async () => {
    const sdk = new FakeClaudeSdk();

    await expect(
      forkClaudeConversation({
        sdk,
        sessionId: "session-1",
        transcriptPath: "/claude/projects/repo/session-1.jsonl",
        turnAnchors: TURN_ANCHORS,
        userMessageId: "user-2",
      }),
    ).rejects.toThrow(/produced no response/);
    expect(sdk.recordedForks).toEqual([]);
  });

  test("refuses a user message outside the tracked conversation", async () => {
    await expect(
      forkClaudeConversation({
        sdk: new FakeClaudeSdk(),
        sessionId: "session-1",
        transcriptPath: "/claude/projects/repo/session-1.jsonl",
        turnAnchors: TURN_ANCHORS,
        userMessageId: "user-9",
      }),
    ).rejects.toThrow(/not in the tracked conversation/);
  });
});

describe("cancelUnansweredToolCalls", () => {
  function toolCall(callId: string, status: "running" | "completed"): { item: AgentTimelineItem } {
    const detail = { type: "shell" as const, command: "true" };
    return { item: { type: "tool_call", callId, name: "Bash", detail, status, error: null } };
  }

  test("cancels a call the transcript never answers, and leaves an answered one alone", () => {
    const reply = { item: { type: "assistant_message" as const, text: "on it" } };
    const entries = [
      toolCall("answered", "running"),
      toolCall("answered", "completed"),
      reply,
      toolCall("unanswered", "running"),
    ];

    expect(cancelUnansweredToolCalls(entries)).toEqual([
      toolCall("answered", "running"),
      toolCall("answered", "completed"),
      reply,
      { item: { ...toolCall("unanswered", "running").item, status: "canceled" } },
    ]);
  });
});
