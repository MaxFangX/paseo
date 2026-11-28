// PATCH(steer-only): fork-only module.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import type { ManagedAgent, SteerOnlyResult } from "./agent-manager.js";
import type { AgentPromptInput, AgentRunOptions, AgentStreamEvent } from "./agent-sdk-types.js";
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
 * Deps over a loaded agent whose manager answers each steer with `steer`, and starts a turn
 * when asked only if `idle`. It records what it steered and what it started.
 */
function steerOnlyDeps(
  steer: SteerOnlyResult | Error,
  options: { idle?: boolean } = {},
): { deps: SteerOnlyDeps; steers: Sent[]; starts: Sent[] } {
  const storageDir = mkdtempSync(path.join(tmpdir(), "steer-only-"));
  onTestFinished(() => rmSync(storageDir, { recursive: true, force: true }));
  const steers: Sent[] = [];
  const starts: Sent[] = [];
  const deps: SteerOnlyDeps = {
    agentManager: {
      getAgent: (agentId) => (agentId === "agent-1" ? ({ id: agentId } as ManagedAgent) : null),
      createAgent: unexpected,
      getRegisteredProviderIds: unexpected,
      hydrateTimelineFromProvider: unexpected,
      resumeAgentFromPersistence: unexpected,
      steerOnly: async (agentId, prompt, runOptions) => {
        steers.push({ agentId, prompt, options: runOptions });
        if (steer instanceof Error) throw steer;
        return steer;
      },
      startIfIdle: (agentId, prompt, runOptions) => {
        if (!options.idle) return null;
        starts.push({ agentId, prompt, options: runOptions });
        if (prompt === "/compact") return "out_of_band";
        return (async function* (): AsyncGenerator<AgentStreamEvent> {})();
      },
      waitForAgentRunStart: async () => {},
    },
    agentStorage: new AgentStorage(storageDir, createTestLogger()),
    logger: createTestLogger(),
  };
  return { deps, steers, starts };
}

const REQUEST = {
  type: "agent.steer_only.request",
  requestId: "steer-1",
  agentId: "agent-1",
  text: "hello",
} as const;
const NO_TURN = { steered: false, reason: "no turn is running" } as const;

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
        '<paseo-system version="1" kind="agent-message" source-agent-id="sender-1" ' +
        'message-id="message-1">\nhello\n</paseo-system>',
      options: { clientMessageId: "message-1" },
    },
  ]);
});

test("leaves an idle agent alone unless asked to start it", async () => {
  const { deps, starts } = steerOnlyDeps(NO_TURN, { idle: true });

  await expect(buildAgentSteerOnlyResponse(deps, REQUEST)).resolves.toMatchObject({
    delivery: null,
    reason: "no turn is running",
    error: null,
  });

  expect(starts).toEqual([]);
});

test("asked to, starts an idle agent on the message it could not steer", async () => {
  const { deps, steers, starts } = steerOnlyDeps(NO_TURN, { idle: true });

  await expect(
    buildAgentSteerOnlyResponse(deps, { ...REQUEST, messageId: "message-1", startWhenIdle: true }),
  ).resolves.toMatchObject({ delivery: "started", reason: null, error: null });

  expect(starts).toEqual(steers);
  expect(starts).toEqual([
    { agentId: "agent-1", prompt: "hello", options: { clientMessageId: "message-1" } },
  ]);
});

test("asked to start, reports a command the idle agent ran outside a turn", async () => {
  const { deps } = steerOnlyDeps(NO_TURN, { idle: true });

  await expect(
    buildAgentSteerOnlyResponse(deps, { ...REQUEST, text: "/compact", startWhenIdle: true }),
  ).resolves.toMatchObject({ delivery: "out_of_band", reason: null, error: null });
});

test("asked to start, still only steers an agent whose turn runs", async () => {
  const { deps, starts } = steerOnlyDeps({ steered: true }, { idle: true });

  await expect(
    buildAgentSteerOnlyResponse(deps, { ...REQUEST, startWhenIdle: true }),
  ).resolves.toMatchObject({ delivery: "steered" });

  expect(starts).toEqual([]);
});

test.each([
  { steer: { steered: false, reason: "a permission prompt is waiting" } as const, idle: true },
  { steer: NO_TURN, idle: false },
])("asked to start, starts nothing when the agent is not idle: %o", async ({ steer, idle }) => {
  const { deps, starts } = steerOnlyDeps(steer, { idle });

  await expect(
    buildAgentSteerOnlyResponse(deps, { ...REQUEST, startWhenIdle: true }),
  ).resolves.toMatchObject({
    delivery: null,
    reason: idle ? "a permission prompt is waiting" : "a turn is starting or ending",
    error: null,
  });

  expect(starts).toEqual([]);
});

test("reports a steer whose delivery is unknown as an error, not as a reason", async () => {
  const { deps } = steerOnlyDeps(new Error("connection lost after delivery"));

  await expect(buildAgentSteerOnlyResponse(deps, REQUEST)).resolves.toMatchObject({
    delivery: null,
    reason: null,
    error: "connection lost after delivery",
  });
});
