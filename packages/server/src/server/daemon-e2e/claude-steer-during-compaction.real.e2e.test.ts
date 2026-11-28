// PATCH(steer-waits-for-compaction): fork-only module.
//
// Real-Claude proof that a message steered at an agent while it compacts leaves the compaction
// to finish and is answered after it: during a `/compact`, and during an auto-compaction at the
// start of a turn, whose own work then carries on. No turn is canceled in either. Uses the
// locally logged-in `claude` CLI, as native-fork.real.e2e.test.ts does.
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, onTestFinished, test } from "vitest";

import { isCommandAvailable } from "../../executable-resolution/executable-resolution.js";
import type { AgentTimelineItem } from "../agent/agent-sdk-types.js";
import { ClaudeAgentClient } from "../agent/providers/claude/agent.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createMessageCollector, type MessageCollector } from "../test-utils/message-collector.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import {
  closeRewindSession,
  fetchTimelineItems,
  textByRole,
  tmpRewindCwd,
} from "./test-utils/rewind-helpers.js";

const TURN_TIMEOUT_MS = 180_000;

/** Claude Code refuses to compact a short conversation, so build one worth summarizing. */
const ESSAY_PROMPTS = ["lighthouses", "canals", "bridges"].map(
  (topic) => `Write about 400 words on the history of ${topic}.`,
);
const AUTO_COMPACTED_PROMPT = "Write about 400 words on the history of tunnels.";
const STEER_TOKEN = "PASEO_SWC_STEERED_5512";
const STEER_PROMPT = `Reply exactly: ${STEER_TOKEN}`;
const STEER_SUFFIX_PROMPT = `One more thing: end your reply with the word ${STEER_TOKEN}.`;

/** Makes Claude Code compact before every model call, once there is enough to summarize. */
const AUTO_COMPACT_ENV = "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE";

function compactions(items: AgentTimelineItem[], status: "loading" | "completed"): number {
  return items.filter((item) => item.type === "compaction" && item.status === status).length;
}

function userTexts(items: AgentTimelineItem[]): string[] {
  return items.filter((item) => item.type === "user_message").map((item) => item.text);
}

describe("daemon E2E (real claude) - steer during compaction", () => {
  let canRun = false;
  let client: DaemonClient;
  let daemon: TestPaseoDaemon;
  let collector: MessageCollector;

  beforeAll(async () => {
    canRun = await isCommandAvailable("claude");
    if (!canRun) {
      return;
    }
    const logger = pino({ level: "silent" });
    daemon = await createTestPaseoDaemon({
      agentClients: { claude: new ClaudeAgentClient({ logger }) },
      logger,
    });
    client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    collector = createMessageCollector(client);
  }, 30_000);

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
  });

  beforeEach((context) => {
    if (!canRun) {
      context.skip();
    }
  });

  /** The timeline once `ready` holds. Polled: a timeline row sends no agent update. */
  async function waitForTimeline(
    agentId: string,
    ready: (items: AgentTimelineItem[]) => boolean,
  ): Promise<AgentTimelineItem[]> {
    const deadline = Date.now() + TURN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const items = await fetchTimelineItems(client, agentId);
      if (ready(items)) return items;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting on ${agentId}'s timeline`);
  }

  /** How many of the agent's turns ended as `ending`, as the daemon streamed them. */
  function turnsEnded(agentId: string, ending: "turn_completed" | "turn_canceled"): number {
    return collector.messages.filter(
      (message) =>
        message.type === "agent_stream" &&
        message.payload.agentId === agentId &&
        message.payload.event.type === ending,
    ).length;
  }

  async function createAgent(title: string): Promise<{ id: string; cwd: string }> {
    const cwd = tmpRewindCwd(`daemon-real-${title}-`);
    const agent = await client.createAgent({
      cwd,
      title,
      provider: "claude",
      model: "haiku",
      modeId: "bypassPermissions",
    });
    // The daemon streams an agent's turn events only to a client subscribed to its timeline.
    await client.subscribeAgentTimeline(agent.id, () => {}).ready;
    return { id: agent.id, cwd };
  }

  async function sendTurn(agentId: string, prompt: string): Promise<void> {
    await client.sendMessage(agentId, prompt);
    const finish = await client.waitForFinish(agentId, TURN_TIMEOUT_MS);
    expect(finish.status).toBe("idle");
    expect(finish.final?.lastError).toBeUndefined();
  }

  /** Steers `prompt` in, and returns the timeline once the agent has answered it and is idle. */
  async function steerAndFinish(agentId: string, prompt: string): Promise<AgentTimelineItem[]> {
    await client.sendMessage(agentId, prompt, { activeTurnBehavior: "steer" });
    await waitForTimeline(agentId, (items) =>
      textByRole(items, "assistant_message").includes(STEER_TOKEN),
    );
    const finish = await client.waitForFinish(agentId, TURN_TIMEOUT_MS);
    expect(finish.status).toBe("idle");
    expect(finish.final?.lastError).toBeUndefined();
    return fetchTimelineItems(client, agentId);
  }

  test("a steer sent during /compact waits for the compaction, then is answered", async () => {
    const agent = await createAgent("claude-steer-during-compact");

    try {
      for (const prompt of ESSAY_PROMPTS) {
        await sendTurn(agent.id, prompt);
      }

      await client.sendMessage(agent.id, "/compact");
      await waitForTimeline(agent.id, (items) => compactions(items, "loading") === 1);
      const items = await steerAndFinish(agent.id, STEER_PROMPT);

      expect(compactions(items, "completed")).toBe(1);
      expect(userTexts(items)).toEqual([...ESSAY_PROMPTS, "/compact", STEER_PROMPT]);
      expect(turnsEnded(agent.id, "turn_completed")).toBeGreaterThan(ESSAY_PROMPTS.length);
      expect(turnsEnded(agent.id, "turn_canceled")).toBe(0);
    } finally {
      await client.deleteAgent(agent.id).catch(() => undefined);
      closeRewindSession({ cwd: agent.cwd });
    }
  }, 600_000);

  test("a steer sent during an auto-compaction leaves it and the turn's work alone", async () => {
    process.env[AUTO_COMPACT_ENV] = "1";
    onTestFinished(() => {
      delete process.env[AUTO_COMPACT_ENV];
    });
    const agent = await createAgent("claude-steer-during-auto-compaction");

    try {
      // Each turn opens by trying to compact. The first ones find too little to summarize.
      for (const prompt of ESSAY_PROMPTS) {
        await sendTurn(agent.id, prompt);
      }
      const before = await fetchTimelineItems(client, agent.id);

      await client.sendMessage(agent.id, AUTO_COMPACTED_PROMPT);
      await waitForTimeline(
        agent.id,
        (items) => compactions(items, "loading") === compactions(before, "loading") + 1,
      );
      const items = await steerAndFinish(agent.id, STEER_SUFFIX_PROMPT);

      // The compaction under way finished. A later model call of the turn may compact again.
      expect(compactions(items, "completed")).toBeGreaterThan(compactions(before, "completed"));
      expect(userTexts(items)).toEqual([
        ...ESSAY_PROMPTS,
        AUTO_COMPACTED_PROMPT,
        STEER_SUFFIX_PROMPT,
      ]);
      // The turn the steer joined still did its own work.
      const reply = textByRole(items.slice(before.length), "assistant_message");
      expect(reply.toLowerCase()).toContain("tunnel");
      expect(reply.length).toBeGreaterThan(1_000);
      expect(turnsEnded(agent.id, "turn_completed")).toBeGreaterThan(ESSAY_PROMPTS.length);
      expect(turnsEnded(agent.id, "turn_canceled")).toBe(0);
    } finally {
      await client.deleteAgent(agent.id).catch(() => undefined);
      closeRewindSession({ cwd: agent.cwd });
    }
  }, 600_000);
});
