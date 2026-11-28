// PATCH(steer-only): fork-only module.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import type { SteerOnlyResult } from "./agent-manager.js";
import type { AgentPromptInput, AgentRunOptions } from "./agent-sdk-types.js";
import { AgentStorage } from "./agent-storage.js";
import { buildAgentSteerOnlyResponse, type SteerOnlyDeps } from "./steer-only.js";

interface Steer {
  agentId: string;
  prompt: AgentPromptInput;
  options?: AgentRunOptions;
}

/** Deps whose manager records each steer and answers it with `outcome`. */
function steerOnlyDeps(outcome: SteerOnlyResult | Error): { deps: SteerOnlyDeps; steers: Steer[] } {
  const storageDir = mkdtempSync(path.join(tmpdir(), "steer-only-"));
  onTestFinished(() => rmSync(storageDir, { recursive: true, force: true }));
  const steers: Steer[] = [];
  const deps: SteerOnlyDeps = {
    agentManager: {
      getAgent: () => null,
      steerOnly: async (agentId, prompt, options) => {
        steers.push({ agentId, prompt, options });
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    },
    agentStorage: new AgentStorage(storageDir, createTestLogger()),
    logger: createTestLogger(),
  };
  return { deps, steers };
}

const REQUEST = {
  type: "agent.steer_only.request",
  requestId: "steer-1",
  agentId: "agent-1",
  text: "hello",
} as const;

test("steers a person's message as written, under a message id", async () => {
  const { deps, steers } = steerOnlyDeps({ steered: true });

  await expect(buildAgentSteerOnlyResponse(deps, REQUEST)).resolves.toEqual({
    requestId: "steer-1",
    agentId: "agent-1",
    steered: true,
    reason: null,
    error: null,
  });

  expect(steers).toEqual([
    { agentId: "agent-1", prompt: "hello", options: { clientMessageId: expect.any(String) } },
  ]);
});

test("steers an agent's message in its envelope, under the request's message id", async () => {
  const { deps, steers } = steerOnlyDeps({ steered: true });

  await buildAgentSteerOnlyResponse(deps, {
    ...REQUEST,
    sourceAgentId: "sender-1",
    messageId: "message-1",
  });

  expect(steers).toEqual([
    {
      agentId: "agent-1",
      prompt:
        '<paseo-system version="1" kind="agent-message" source-agent-id="sender-1" ' +
        'message-id="message-1">\nhello\n</paseo-system>',
      options: { clientMessageId: "message-1" },
    },
  ]);
});

test("says why the agent was left alone", async () => {
  const { deps } = steerOnlyDeps({ steered: false, reason: "no turn is running" });

  await expect(buildAgentSteerOnlyResponse(deps, REQUEST)).resolves.toMatchObject({
    steered: false,
    reason: "no turn is running",
    error: null,
  });
});

test("reports a steer whose delivery is unknown as an error, not as a reason", async () => {
  const { deps } = steerOnlyDeps(new Error("connection lost after delivery"));

  await expect(buildAgentSteerOnlyResponse(deps, REQUEST)).resolves.toMatchObject({
    steered: false,
    reason: null,
    error: "connection lost after delivery",
  });
});
