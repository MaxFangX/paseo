// PATCH(native-fork): fork-only module.
//
// Real-provider proof that a native fork keeps what the source learned, beside the source and
// in another workspace. Claude learns a secret through a tool, whose result the fork-context
// attachment would drop. Codex's tool host does not launch under this harness, so Codex is
// told the secret instead. Uses the locally logged-in `claude` and `codex` CLIs rather than
// the shared OpenRouter harness, which this machine has no key for.
//
// Each provider is also forked while a turn runs, at a finished turn and as it stands: Claude in
// the middle of a tool call, Codex in the middle of a long reply.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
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
  fileExists,
  textByRole,
  tmpRewindCwd,
} from "./test-utils/rewind-helpers.js";

const TURN_TIMEOUT_MS = 180_000;
const SECRET = "SECRET_ALPHA_4821";

interface ForkProvider {
  provider: AgentProvider;
  config: { model?: string; modeId: string; thinkingOptionId?: string };
  createClient: (logger: pino.Logger) => AgentClient;
  /** How turn 1 teaches the secret: by writing it with a tool, or by saying it. */
  learnsByTool: boolean;
  /** A turn slow enough to be forked twice while it runs. */
  slowTurn: {
    prompt: string;
    /** Whether the source's timeline shows the turn under way. */
    underWay: (items: AgentTimelineItem[]) => boolean;
  };
}

/** Claude Code refuses a bare `sleep`. */
const SLOW_COMMAND = "perl -e 'sleep 40'";
const SLOW_TURN_DONE = "PASEO_NF_SLOW_DONE";

const PROVIDERS: ForkProvider[] = [
  {
    provider: "claude",
    config: { model: "haiku", modeId: "bypassPermissions" },
    createClient: (logger) => new ClaudeAgentClient({ logger }),
    learnsByTool: true,
    slowTurn: {
      prompt:
        `PASEO_NF_SLOW. Run the bash command \`${SLOW_COMMAND}\` once, in the foreground. ` +
        `When it returns, reply exactly: ${SLOW_TURN_DONE}`,
      underWay: (items) =>
        items.some(
          (item) =>
            item.type === "tool_call" &&
            item.status === "running" &&
            JSON.stringify(item).includes(SLOW_COMMAND),
        ),
    },
  },
  {
    provider: "codex",
    config: { modeId: "full-access", thinkingOptionId: "low" },
    createClient: (logger) => new CodexAppServerAgentClient(logger),
    learnsByTool: false,
    slowTurn: {
      prompt:
        "PASEO_NF_SLOW. Write out the integers from 1 to 900 in English words, one per line, " +
        `with no other text. After the last one, write exactly: ${SLOW_TURN_DONE}`,
      underWay: (items) => items.at(-1)?.type === "assistant_message",
    },
  },
];

interface Harness {
  client: DaemonClient;
  daemon: TestPaseoDaemon;
}

function turnOnePrompt(learnsByTool: boolean): string {
  return learnsByTool
    ? [
        "PASEO_NF_T1.",
        `Create the file turn-1.txt in the current directory containing exactly: ${SECRET}`,
        "When the file is saved, reply exactly: PASEO_NF_T1_DONE",
      ].join("\n")
    : `PASEO_NF_T1. The secret code is ${SECRET}. Remember it. Reply exactly: PASEO_NF_T1_DONE`;
}

const TURN_TWO_PROMPT = "PASEO_NF_T2. Reply exactly: PASEO_NF_T2_DONE";
const RECALL_PROMPT =
  "PASEO_NF_RECALL. Without reading any files or running any tools, what was the secret code " +
  "from earlier in this conversation? Reply with only the code.";

/** Recalls the secret into a file in the copy's own directory, or in words. */
function forkPrompt(learnsByTool: boolean): string {
  return learnsByTool
    ? [
        "PASEO_NF_FORK. Without reading any files, create the file fork.txt in the current",
        `directory containing exactly the secret code from earlier in this conversation.`,
        "When the file is saved, reply exactly: PASEO_NF_FORK_DONE",
      ].join(" ")
    : RECALL_PROMPT;
}

/** What the attachment flow would have sent; a native fork must not restate it. */
const STALE_CHAT_HISTORY = {
  type: "text" as const,
  mimeType: "text/plain" as const,
  contextKind: "chat_history",
  title: "Chat history",
  text: "<chat-history-summary>PASEO_NF_STALE</chat-history-summary>",
};

async function sendTurn(harness: Harness, agentId: string, prompt: string): Promise<void> {
  await harness.client.sendMessage(agentId, prompt);
  const finish = await harness.client.waitForFinish(agentId, TURN_TIMEOUT_MS);
  expect(finish.status).toBe("idle");
  expect(finish.final?.lastError).toBeUndefined();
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

function userTexts(items: AgentTimelineItem[]): string[] {
  return items.filter((item) => item.type === "user_message").map((item) => item.text);
}

function expectSessionId(value: string | null | undefined): asserts value is string {
  expect(value).toMatch(/^[a-f0-9-]{36}$/);
}

/** The id of the last assistant message in the turn opened by the user message holding `token`. */
function assistantMessageIdOfTurn(items: AgentTimelineItem[], token: string): string {
  const start = items.findIndex(
    (item) => item.type === "user_message" && item.text.includes(token),
  );
  if (start < 0) {
    throw new Error(`Timeline has no user message for ${token}`);
  }
  let end = items.findIndex((item, index) => index > start && item.type === "user_message");
  if (end < 0) {
    end = items.length;
  }
  const assistant = items
    .slice(start, end)
    .findLast((item) => item.type === "assistant_message" && item.messageId);
  if (!assistant || assistant.type !== "assistant_message" || !assistant.messageId) {
    throw new Error(`Turn ${token} has no assistant message id`);
  }
  return assistant.messageId;
}

describe.each(PROVIDERS)("daemon E2E (real $provider) - native fork", (spec) => {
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
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.1.70",
    });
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

  test("forks a completed turn into an agent that remembers what the source learned", async () => {
    const cwd = tmpRewindCwd(`daemon-real-${spec.provider}-native-fork-`);
    await writeFile(path.join(cwd, "baseline.txt"), "BASE\n", "utf8");
    const source = await harness.client.createAgent({
      cwd,
      title: `${spec.provider}-native-fork`,
      provider: spec.provider,
      ...spec.config,
    });

    try {
      await sendTurn(harness, source.id, turnOnePrompt(spec.learnsByTool));
      await expect(fileExists(path.join(cwd, "turn-1.txt"))).resolves.toBe(spec.learnsByTool);
      await sendTurn(harness, source.id, TURN_TWO_PROMPT);

      const sourceItems = await fetchTimelineItems(harness.client, source.id);
      expect(userTexts(sourceItems)).toHaveLength(2);
      const sourceSnapshot = await harness.client.fetchAgent({ agentId: source.id });
      const sourceSessionId = sourceSnapshot?.agent.persistence?.sessionId;
      expectSessionId(sourceSessionId);

      // Fork after turn 1: the copy keeps turn 1, and drops turn 2.
      const forked = await harness.client.forkAgentNatively(source.id, {
        boundaryMessageId: assistantMessageIdOfTurn(sourceItems, "PASEO_NF_T1"),
      });
      if (!forked.agent) throw new Error("fork returned no agent");
      expect(forked.agent.id).not.toBe(source.id);
      expect(forked.agent.cwd).toBe(cwd);
      expect(forked.agent.currentModeId).toBe(spec.config.modeId);
      expect(forked.agent.model).toBe(sourceSnapshot?.agent.model);
      expectSessionId(forked.agent.persistence?.sessionId);
      expect(forked.agent.persistence?.sessionId).not.toBe(sourceSessionId);

      const forkedItems = await fetchTimelineItems(harness.client, forked.agent.id);
      expect(userTexts(forkedItems)).toEqual([turnOnePrompt(spec.learnsByTool)]);
      expect(textByRole(forkedItems, "assistant_message")).toContain("PASEO_NF_T1_DONE");
      expect(forkedItems.some((item) => item.type === "tool_call")).toBe(spec.learnsByTool);

      // The copy answers from what the source learned, tool result included.
      await sendTurn(harness, forked.agent.id, RECALL_PROMPT);
      const recalled = await fetchTimelineItems(harness.client, forked.agent.id);
      expect(textByRole(recalled.slice(forkedItems.length), "assistant_message")).toContain(SECRET);

      // The source is untouched by the fork.
      const sourceAfter = await harness.client.fetchAgent({ agentId: source.id });
      expect(sourceAfter?.agent.status).toBe("idle");
      expect(sourceAfter?.agent.persistence?.sessionId).toBe(sourceSessionId);
      expect(userTexts(await fetchTimelineItems(harness.client, source.id))).toHaveLength(2);

      // Fork after the last turn: the copy keeps everything.
      const whole = await harness.client.forkAgentNatively(source.id, {
        boundaryMessageId: assistantMessageIdOfTurn(sourceItems, "PASEO_NF_T2"),
      });
      if (!whole.agent) throw new Error("fork returned no agent");
      const wholeItems = await fetchTimelineItems(harness.client, whole.agent.id);
      expect(userTexts(wholeItems)).toEqual([turnOnePrompt(spec.learnsByTool), TURN_TWO_PROMPT]);
    } finally {
      closeRewindSession({ agentId: source.id, cwd });
    }
  }, 600_000);

  test("forks into another workspace and directory through workspace.create", async () => {
    const sourceCwd = tmpRewindCwd(`daemon-real-${spec.provider}-native-fork-src-`);
    const targetCwd = tmpRewindCwd(`daemon-real-${spec.provider}-native-fork-dst-`);
    const source = await harness.client.createAgent({
      cwd: sourceCwd,
      title: `${spec.provider}-native-fork-source`,
      provider: spec.provider,
      ...spec.config,
    });
    let forkedId: string | null = null;

    try {
      await sendTurn(harness, source.id, turnOnePrompt(spec.learnsByTool));
      const sourceItems = await fetchTimelineItems(harness.client, source.id);
      const sourceSessionId = (await harness.client.fetchAgent({ agentId: source.id }))?.agent
        .persistence?.sessionId;
      expectSessionId(sourceSessionId);

      const created = await harness.client.createWorkspace({
        source: { kind: "directory", path: targetCwd },
        idempotencyKey: `native-fork-${spec.provider}-${Date.now()}`,
        agent: {
          config: { provider: spec.provider, cwd: targetCwd, ...spec.config },
          initialPrompt: forkPrompt(spec.learnsByTool),
          clientMessageId: `native-fork-${Date.now()}`,
          attachments: [STALE_CHAT_HISTORY],
          forkFrom: {
            agentId: source.id,
            boundaryMessageId: assistantMessageIdOfTurn(sourceItems, "PASEO_NF_T1"),
          },
        },
      });
      expect(created.error).toBeNull();
      const forked = created.agent;
      if (!forked) throw new Error("workspace.create returned no agent");
      forkedId = forked.id;
      expect(forked.id).not.toBe(source.id);
      expect(forked.cwd).toBe(targetCwd);
      expect(forked.workspaceId).toBe(created.workspace?.id);
      expect(forked.currentModeId).toBe(spec.config.modeId);
      expectSessionId(forked.persistence?.sessionId);
      expect(forked.persistence?.sessionId).not.toBe(sourceSessionId);

      const finish = await harness.client.waitForFinish(forked.id, TURN_TIMEOUT_MS);
      expect(finish.status).toBe("idle");
      expect(finish.final?.lastError).toBeUndefined();

      // The copy holds the source's turn, then the prompt alone: no attachment restates it.
      const items = await fetchTimelineItems(harness.client, forked.id);
      expect(userTexts(items)).toEqual([
        turnOnePrompt(spec.learnsByTool),
        forkPrompt(spec.learnsByTool),
      ]);
      expect(JSON.stringify(items)).not.toContain("PASEO_NF_STALE");

      // It recalls the secret and works in its own directory.
      if (spec.learnsByTool) {
        await expect(readFile(path.join(targetCwd, "fork.txt"), "utf8")).resolves.toContain(SECRET);
        await expect(fileExists(path.join(sourceCwd, "fork.txt"))).resolves.toBe(false);
      } else {
        expect(textByRole(items, "assistant_message")).toContain(SECRET);
      }
    } finally {
      closeRewindSession({ agentId: source.id, cwd: sourceCwd });
      if (forkedId) closeRewindSession({ agentId: forkedId, cwd: targetCwd });
    }
  }, 600_000);

  test("forks while a turn runs, at a finished turn and as the session stands", async () => {
    const cwd = tmpRewindCwd(`daemon-real-${spec.provider}-native-fork-running-`);
    const source = await harness.client.createAgent({
      cwd,
      title: `${spec.provider}-native-fork-running`,
      provider: spec.provider,
      ...spec.config,
    });

    try {
      await sendTurn(harness, source.id, turnOnePrompt(spec.learnsByTool));
      const sourceSessionId = (await harness.client.fetchAgent({ agentId: source.id }))?.agent
        .persistence?.sessionId;
      expectSessionId(sourceSessionId);

      await harness.client.sendMessage(source.id, spec.slowTurn.prompt);
      const sourceItems = await waitForTimeline(harness, source.id, spec.slowTurn.underWay);

      // At the finished turn: the copy drops the running turn.
      const atTurnOne = await harness.client.forkAgentNatively(source.id, {
        boundaryMessageId: assistantMessageIdOfTurn(sourceItems, "PASEO_NF_T1"),
      });
      if (!atTurnOne.agent) throw new Error("fork at the finished turn returned no agent");
      expect(userTexts(await fetchTimelineItems(harness.client, atTurnOne.agent.id))).toEqual([
        turnOnePrompt(spec.learnsByTool),
      ]);

      // As it stands: the copy ends inside the running turn.
      const asItStands = await harness.client.forkAgentNatively(source.id);
      if (!asItStands.agent) throw new Error("fork of the running turn returned no agent");
      expect(asItStands.agent.persistence?.sessionId).not.toBe(sourceSessionId);
      const forkedItems = await fetchTimelineItems(harness.client, asItStands.agent.id);
      expect(userTexts(forkedItems)).toEqual([
        turnOnePrompt(spec.learnsByTool),
        spec.slowTurn.prompt,
      ]);
      expect(textByRole(forkedItems, "assistant_message")).not.toContain(SLOW_TURN_DONE);
      if (spec.learnsByTool) {
        // Nothing will answer the copied tool call, so it shows as canceled, not running.
        expect(
          forkedItems.filter((item) => item.type === "tool_call").map((item) => item.status),
        ).toEqual(["completed", "canceled"]);
      }

      // The copy resumes from inside the turn and still knows what the source learned.
      await sendTurn(harness, asItStands.agent.id, RECALL_PROMPT);
      const recalled = await fetchTimelineItems(harness.client, asItStands.agent.id);
      expect(textByRole(recalled.slice(forkedItems.length), "assistant_message")).toContain(SECRET);

      // The source's turn runs on to its end, in its own session.
      const finish = await harness.client.waitForFinish(source.id, TURN_TIMEOUT_MS);
      expect(finish.status).toBe("idle");
      expect(finish.final?.lastError).toBeUndefined();
      expect(finish.final?.persistence?.sessionId).toBe(sourceSessionId);
      expect(
        textByRole(await fetchTimelineItems(harness.client, source.id), "assistant_message"),
      ).toContain(SLOW_TURN_DONE);
    } finally {
      closeRewindSession({ agentId: source.id, cwd });
    }
  }, 600_000);
});
