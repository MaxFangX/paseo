// PATCH(compaction-size-after): a compaction row carries the context's size after, as well as
// before, both live and read back from the transcript.
import { expect, onTestFinished, test } from "vitest";
import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentTimelineItem } from "../../agent-sdk-types.js";
import { ClaudeAgentClient, convertClaudeHistoryEntry } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";

const COMPACTED = {
  type: "compaction",
  status: "completed",
  trigger: "manual",
  preTokens: 193_000,
  postTokens: 93_000,
};

/** Stands in for a Claude Code process that answers each prompt by compacting. */
class CompactingQuery {
  private readonly output: AsyncGenerator<SDKMessage>;

  constructor(input: ClaudeQueryInput) {
    this.output = this.events(input);
  }

  private async *events(input: ClaudeQueryInput): AsyncGenerator<SDKMessage> {
    if (typeof input.prompt === "string") throw new Error("Expected streaming input");
    const session_id = "compaction-size-session";
    for await (const _prompt of input.prompt) {
      yield { type: "system", subtype: "init", session_id } as SDKMessage;
      yield { type: "system", subtype: "status", status: "compacting", session_id } as SDKMessage;
      yield {
        type: "system",
        subtype: "compact_boundary",
        uuid: "compact-boundary-1",
        session_id,
        compact_metadata: { trigger: "manual", pre_tokens: 193_000, post_tokens: 93_000 },
      } as SDKMessage;
      yield {
        type: "result",
        subtype: "success",
        usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
        total_cost_usd: 0,
      } as SDKMessage;
    }
  }

  next() {
    return this.output.next();
  }
  return() {
    return this.output.return(undefined);
  }
  close() {}
  async interrupt() {}
  async setPermissionMode() {}
  async setModel() {}
  async supportedCommands() {
    return [];
  }
  [Symbol.asyncIterator]() {
    return this;
  }
}

test("a live compaction row carries the size after", async () => {
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude",
    queryFactory: (input) => new CompactingQuery(input) as unknown as Query,
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
  onTestFinished(() => session.close());

  const items: AgentTimelineItem[] = [];
  const completed = new Promise<void>((resolve, reject) => {
    session.subscribe((event) => {
      if (event.type === "timeline") items.push(event.item);
      else if (event.type === "turn_completed") resolve();
      else if (event.type === "turn_failed") reject(new Error(event.error));
    });
  });
  await session.startTurn("/compact");
  await completed;

  expect(items).toContainEqual(COMPACTED);
});

test.each([
  { compactMetadata: { trigger: "manual", preTokens: 193_000, postTokens: 93_000 } },
  { compact_metadata: { trigger: "manual", pre_tokens: 193_000, post_tokens: 93_000 } },
])("a compaction row read back from the transcript carries the size after", async (metadata) => {
  const entry = { type: "system", subtype: "compact_boundary", ...metadata };

  expect(await convertClaudeHistoryEntry(entry, () => [])).toEqual([COMPACTED]);
});
