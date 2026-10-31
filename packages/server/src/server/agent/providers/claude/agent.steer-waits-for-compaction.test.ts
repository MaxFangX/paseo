// PATCH(steer-waits-for-compaction): a steer sent while Claude compacts is handed to Claude
// Code, which holds it until the compaction is done, instead of being refused.
import { expect, onTestFinished, test } from "vitest";
import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";

const SESSION_ID = "steer-waits-for-compaction-session";

/**
 * Stands in for a Claude Code process whose first prompt starts a compaction that lasts until
 * `finishCompaction` is called. It records every message it is handed.
 */
class CompactingQuery {
  readonly received: SDKUserMessage[] = [];
  interrupts = 0;
  private readonly output: AsyncGenerator<SDKMessage>;
  private compactionFinished!: () => void;
  private readonly compaction = new Promise<void>((resolve) => {
    this.compactionFinished = resolve;
  });
  private announceCompacting!: () => void;
  readonly compacting = new Promise<void>((resolve) => {
    this.announceCompacting = resolve;
  });

  constructor(input: ClaudeQueryInput) {
    this.output = this.events(input);
  }

  finishCompaction(): void {
    this.compactionFinished();
  }

  private async *events(input: ClaudeQueryInput): AsyncGenerator<SDKMessage> {
    if (typeof input.prompt === "string") throw new Error("Expected streaming input");
    const prompts = input.prompt[Symbol.asyncIterator]();
    this.received.push((await prompts.next()).value);
    yield { type: "system", subtype: "init", session_id: SESSION_ID } as SDKMessage;
    yield {
      type: "system",
      subtype: "status",
      status: "compacting",
      session_id: SESSION_ID,
    } as SDKMessage;
    this.announceCompacting();
    await this.compaction;
    yield {
      type: "system",
      subtype: "compact_boundary",
      uuid: "compact-boundary-1",
      session_id: SESSION_ID,
      compact_metadata: { trigger: "manual", pre_tokens: 2_000, post_tokens: 500 },
    } as SDKMessage;
    yield this.result();

    // Claude Code reads a message it was handed during the compaction only now.
    this.received.push((await prompts.next()).value);
  }

  private result(): SDKMessage {
    return {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
      total_cost_usd: 0,
    } as SDKMessage;
  }

  next() {
    return this.output.next();
  }
  return() {
    return this.output.return(undefined);
  }
  close() {}
  async interrupt() {
    this.interrupts += 1;
  }
  async setPermissionMode() {}
  async setModel() {}
  async supportedCommands() {
    return [];
  }
  [Symbol.asyncIterator]() {
    return this;
  }
}

test("a steer sent while Claude compacts is accepted and reaches Claude Code", async () => {
  let query!: CompactingQuery;
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude",
    queryFactory: (input) => {
      query = new CompactingQuery(input);
      return query as unknown as Query;
    },
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
  onTestFinished(() => session.close());
  let turnsCompleted = 0;
  let turnsCanceled = 0;
  session.subscribe((event) => {
    if (event.type === "turn_completed") turnsCompleted += 1;
    if (event.type === "turn_canceled") turnsCanceled += 1;
  });

  const { turnId } = await session.startTurn("/compact");
  await query.compacting;
  await expect(
    session.steerActiveTurn?.("after the compaction", {
      expectedTurnId: turnId,
      clientMessageId: "steer-1",
    }),
  ).resolves.toMatchObject({ status: "accepted" });
  query.finishCompaction();

  // How Claude Code then answers it is for the real-provider test; here, the compaction turn
  // ends undisturbed with the message in Claude Code's hands.
  await expect.poll(() => query.received.length).toBe(2);
  expect(turnsCompleted).toBe(1);
  expect(query.received.map((message) => message.message.content)).toEqual([
    [{ type: "text", text: "/compact" }],
    [{ type: "text", text: "after the compaction" }],
  ]);
  expect(query.received[1].priority).toBe("next");
  expect(query.interrupts).toBe(0);
  expect(turnsCanceled).toBe(0);
});
