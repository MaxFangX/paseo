// PATCH(steer-only): fork-only module.
//
// Real-provider proof that a steer-only send joins a running turn without disturbing it, and
// leaves an idle agent and a turn that refuses the steer exactly as they were; and that, asked
// to, it starts an idle agent but not an archived one. `/compact` stands for the commands that
// never join a turn: it is refused while one runs, and on an idle agent runs as a plain send
// runs it. Uses the locally logged-in `claude` and `codex` CLIs, as native-fork.real.e2e.test.ts
// does.
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { isCommandAvailable } from "../../executable-resolution/executable-resolution.js";
import type { AgentClient, AgentProvider, AgentTimelineItem } from "../agent/agent-sdk-types.js";
import { ClaudeAgentClient } from "../agent/providers/claude/agent.js";
import { CodexAppServerAgentClient } from "../agent/providers/codex-app-server-agent.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import {
  closeRewindSession,
  fetchTimelineItems,
  textByRole,
  tmpRewindCwd,
} from "./test-utils/rewind-helpers.js";

const TURN_TIMEOUT_MS = 180_000;
const SLOW_TURN_DONE = "PASEO_SO_SLOW_DONE";
const STEER_TOKEN = "PASEO_SO_STEERED_7731";
const STEER_PROMPT = `One more thing: end your final reply with the word ${STEER_TOKEN}.`;

/** Claude Code refuses a bare `sleep`. */
const SLOW_COMMAND = "perl -e 'sleep 20'";

interface SteerProvider {
  provider: AgentProvider;
  config: { model?: string; modeId: string; thinkingOptionId?: string };
  createClient: (logger: pino.Logger) => AgentClient;
  /** A turn slow enough to be steered while it runs. */
  slowTurn: {
    prompt: string;
    /** Whether the timeline shows the turn under way. */
    underWay: (items: AgentTimelineItem[]) => boolean;
  };
  /** What becomes of `/compact`: why a running turn is spared it, and how an idle agent runs it. */
  compact: { refusal: string; delivery: "started" | "out_of_band" };
}

const PROVIDERS: SteerProvider[] = [
  {
    provider: "claude",
    config: { model: "haiku", modeId: "bypassPermissions" },
    createClient: (logger) => new ClaudeAgentClient({ logger }),
    slowTurn: {
      prompt:
        `Run the bash command \`${SLOW_COMMAND}\` once, in the foreground. ` +
        `When it returns, reply exactly: ${SLOW_TURN_DONE}`,
      underWay: (items) =>
        items.some(
          (item) =>
            item.type === "tool_call" &&
            item.status === "running" &&
            JSON.stringify(item).includes(SLOW_COMMAND),
        ),
    },
    // Claude takes no slash command as a steer, and compacts in a turn of its own.
    compact: { refusal: "the running turn refused it", delivery: "started" },
  },
  {
    provider: "codex",
    config: { modeId: "full-access", thinkingOptionId: "low" },
    createClient: (logger) => new CodexAppServerAgentClient(logger),
    slowTurn: {
      prompt:
        "Write out the integers from 1 to 400 in English words, one per line, with no other " +
        `text. After the last one, write exactly: ${SLOW_TURN_DONE}`,
      underWay: (items) => items.at(-1)?.type === "assistant_message",
    },
    // Codex compacts outside a turn; steered, the command would join the turn as text.
    compact: { refusal: "the command runs only on an idle agent", delivery: "out_of_band" },
  },
];

interface Harness {
  client: DaemonClient;
  daemon: TestPaseoDaemon;
}

/** The timeline once `underWay` holds. Polled: a timeline row sends no agent update. */
async function waitForTimeline(
  harness: Harness,
  agentId: string,
  underWay: (items: AgentTimelineItem[]) => boolean,
): Promise<AgentTimelineItem[]> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const items = await fetchTimelineItems(harness.client, agentId);
    if (underWay(items)) return items;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${agentId}'s turn to get under way`);
}

function hasCompacted(items: AgentTimelineItem[]): boolean {
  return items.some((item) => item.type === "compaction" && item.status === "completed");
}

function userTexts(items: AgentTimelineItem[]): string[] {
  return items.filter((item) => item.type === "user_message").map((item) => item.text);
}

describe.each(PROVIDERS)("daemon E2E (real $provider) - steer-only", (spec) => {
  let canRun = false;
  let harness: Harness;

  beforeAll(async () => {
    canRun = await isCommandAvailable(spec.provider);
    if (!canRun) {
      return;
    }
    const logger = pino({ level: "silent" });
    const daemon = await createTestPaseoDaemon({
      agentClients: { [spec.provider]: spec.createClient(logger) },
      logger,
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    harness = { client, daemon };
  }, 30_000);

  afterAll(async () => {
    await harness?.client.close().catch(() => undefined);
    await harness?.daemon.close().catch(() => undefined);
  });

  beforeEach((context) => {
    if (!canRun) {
      context.skip();
    }
  });

  test(
    "joins a running turn, and leaves an idle agent and a refusing turn alone",
    async () => {
      const cwd = tmpRewindCwd(`daemon-real-${spec.provider}-steer-only-`);
      const agent = await harness.client.createAgent({
        cwd,
        title: `${spec.provider}-steer-only`,
        provider: spec.provider,
        ...spec.config,
      });

      try {
        // Idle: nothing to join, and no turn starts.
        await expect(
          harness.client.sendWithoutInterrupting(agent.id, STEER_PROMPT),
        ).resolves.toEqual({ delivery: null, reason: "no turn is running" });
        expect((await harness.client.fetchAgent({ agentId: agent.id }))?.agent.status).toBe("idle");
        expect(await fetchTimelineItems(harness.client, agent.id)).toEqual([]);

        await harness.client.sendMessage(agent.id, spec.slowTurn.prompt);
        await waitForTimeline(harness, agent.id, spec.slowTurn.underWay);

        // Refused, whether or not asked to start an idle agent: the turn runs on.
        for (const startWhenIdle of [false, true]) {
          await expect(
            harness.client.sendWithoutInterrupting(agent.id, "/compact", { startWhenIdle }),
          ).resolves.toEqual({ delivery: null, reason: spec.compact.refusal });
        }

        // Steered: the message joins the turn, which finishes its own work as well.
        // Asked to start an idle agent, it still only steers one whose turn runs.
        await expect(
          harness.client.sendWithoutInterrupting(agent.id, STEER_PROMPT, { startWhenIdle: true }),
        ).resolves.toEqual({ delivery: "steered" });
        expect((await harness.client.fetchAgent({ agentId: agent.id }))?.agent.status).toBe(
          "running",
        );

        const finish = await harness.client.waitForFinish(agent.id, TURN_TIMEOUT_MS);
        expect(finish.status).toBe("idle");
        expect(finish.final?.lastError).toBeUndefined();

        const items = await fetchTimelineItems(harness.client, agent.id);
        expect(userTexts(items)).toEqual([spec.slowTurn.prompt, STEER_PROMPT]);
        const replies = textByRole(items, "assistant_message");
        expect(replies).toContain(SLOW_TURN_DONE);
        expect(replies).toContain(STEER_TOKEN);
        expect(
          items.filter((item) => item.type === "tool_call" && item.status !== "completed"),
        ).toEqual([]);
      } finally {
        await harness.client.deleteAgent(agent.id).catch(() => undefined);
        closeRewindSession({ cwd });
      }
    },
    TURN_TIMEOUT_MS + 120_000,
  );

  test(
    "asked to, starts an idle agent, and leaves an archived one archived",
    async () => {
      const cwd = tmpRewindCwd(`daemon-real-${spec.provider}-steer-or-start-`);
      const agent = await harness.client.createAgent({
        cwd,
        title: `${spec.provider}-steer-or-start`,
        provider: spec.provider,
        ...spec.config,
      });
      const prompt = `Reply exactly: ${STEER_TOKEN}`;

      try {
        await expect(
          harness.client.sendWithoutInterrupting(agent.id, prompt, { startWhenIdle: true }),
        ).resolves.toEqual({ delivery: "started" });
        const finish = await harness.client.waitForFinish(agent.id, TURN_TIMEOUT_MS);
        expect(finish.status).toBe("idle");
        expect(finish.final?.lastError).toBeUndefined();

        const items = await fetchTimelineItems(harness.client, agent.id);
        expect(userTexts(items)).toEqual([prompt]);
        expect(textByRole(items, "assistant_message")).toContain(STEER_TOKEN);

        // A command that never joins a turn runs on the idle agent as a plain send runs it.
        await expect(
          harness.client.sendWithoutInterrupting(agent.id, "/compact", { startWhenIdle: true }),
        ).resolves.toEqual({ delivery: spec.compact.delivery });
        const compacted = await waitForTimeline(harness, agent.id, hasCompacted);
        await harness.client.waitForFinish(agent.id, TURN_TIMEOUT_MS);
        expect(userTexts(compacted)).toEqual([prompt, "/compact"]);
        // The command was not answered as a prompt.
        expect(textByRole(compacted.slice(items.length), "assistant_message")).toBe("");

        await harness.client.archiveAgent(agent.id);
        await expect(
          harness.client.sendWithoutInterrupting(agent.id, prompt, { startWhenIdle: true }),
        ).resolves.toEqual({ delivery: null, reason: "the agent is archived" });
        expect((await harness.client.fetchAgent({ agentId: agent.id }))?.agent.archivedAt).toEqual(
          expect.any(String),
        );
        const afterRefusal = userTexts(await fetchTimelineItems(harness.client, agent.id));
        expect(afterRefusal.filter((text) => text === prompt)).toEqual([prompt]);
      } finally {
        await harness.client.deleteAgent(agent.id).catch(() => undefined);
        closeRewindSession({ cwd });
      }
    },
    TURN_TIMEOUT_MS + 60_000,
  );
});
