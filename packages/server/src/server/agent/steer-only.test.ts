// PATCH(steer-only): fork-only module.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager, type SteerOnlyResult } from "./agent-manager.js";
import type { AgentPromptInput, AgentRunOptions } from "./agent-sdk-types.js";
import { AgentStorage } from "./agent-storage.js";
import { buildAgentSteerOnlyResponse, type SteerOnlyDeps } from "./steer-only.js";

interface Sent {
  agentId: string;
  prompt: AgentPromptInput;
  options?: AgentRunOptions;
}

function unexpected(): never {
  throw new Error("A steer-only send must not reach this");
}

/**
 * Deps whose manager answers each steer with `steer`, recording each. A send that does not ask
 * to start an idle agent never reaches its queue. Starting one is tested with real agents in
 * agent-manager.test.ts.
 */
function steerOnlyDeps(steer: SteerOnlyResult | Error): { deps: SteerOnlyDeps; steers: Sent[] } {
  const storageDir = mkdtempSync(path.join(tmpdir(), "steer-only-"));
  onTestFinished(() => rmSync(storageDir, { recursive: true, force: true }));
  const logger = createTestLogger();
  const agentManager = new AgentManager({ clients: {}, logger });
  const steers: Sent[] = [];
  vi.spyOn(agentManager, "steerOnly").mockImplementation(async (agentId, prompt, options) => {
    steers.push({ agentId, prompt, options });
    if (steer instanceof Error) throw steer;
    return steer;
  });
  const deps: SteerOnlyDeps = {
    agentManager,
    agentMessages: { sendDirect: unexpected, list: unexpected },
    agentStorage: new AgentStorage(storageDir, logger),
    logger,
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
    delivery: "steered",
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
        'hello\n\n<paseo-message kind="agent-message" message-id="message-1" ' +
        'source-agent-id="sender-1" length="5"/>',
      options: { clientMessageId: "message-1" },
    },
  ]);
});

test("reports why it left the agent alone", async () => {
  const { deps } = steerOnlyDeps({ steered: false, reason: "no turn is running" });

  await expect(buildAgentSteerOnlyResponse(deps, REQUEST)).resolves.toMatchObject({
    delivery: null,
    reason: "no turn is running",
    error: null,
  });
});

test("reports a steer whose delivery is unknown as an error, not as a reason", async () => {
  const { deps } = steerOnlyDeps(new Error("connection lost after delivery"));

  await expect(buildAgentSteerOnlyResponse(deps, REQUEST)).resolves.toMatchObject({
    delivery: null,
    reason: null,
    error: "connection lost after delivery",
  });
});
