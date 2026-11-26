// PATCH(lazy-model-switch): a model switch on a session with no process starts none.
import { expect, onTestFinished, test } from "vitest";
import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentSession } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";

/** Stands in for a Claude Code process: answers each prompt with one finished turn. */
class ProcessQuery {
  readonly modelsSet: (string | undefined)[] = [];
  private readonly output: AsyncGenerator<SDKMessage>;

  constructor(readonly input: ClaudeQueryInput) {
    this.output = this.events(input);
  }

  private async *events(input: ClaudeQueryInput): AsyncGenerator<SDKMessage> {
    if (typeof input.prompt === "string") throw new Error("Expected streaming input");
    for await (const _prompt of input.prompt) {
      yield {
        type: "system",
        subtype: "init",
        session_id: "lazy-switch-session",
        model: input.options.model,
        permissionMode: input.options.permissionMode,
      } as SDKMessage;
      yield { type: "assistant", message: { content: "DONE" } } as SDKMessage;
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
  async setModel(model?: string) {
    this.modelsSet.push(model);
  }
  async supportedCommands() {
    return [];
  }
  [Symbol.asyncIterator]() {
    return this;
  }
}

/** A session on Haiku in acceptEdits at low thinking, with the processes it launches. */
async function createSession(): Promise<{ session: AgentSession; launches: ProcessQuery[] }> {
  const launches: ProcessQuery[] = [];
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude",
    queryFactory: (input) => {
      const query = new ProcessQuery(input);
      launches.push(query);
      return query as unknown as Query;
    },
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
    model: "claude-haiku-5-5",
    modeId: "acceptEdits",
    thinkingOptionId: "low",
  });
  onTestFinished(() => session.close());
  return { session, launches };
}

async function runTurn(session: AgentSession): Promise<void> {
  const completed = new Promise<void>((resolve, reject) => {
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_completed") resolve();
      else if (event.type === "turn_failed" || event.type === "turn_canceled") {
        reject(new Error(event.type));
      } else return;
      unsubscribe();
    });
  });
  await session.startTurn("Say DONE");
  await completed;
}

test("a model switch with no process starts none, and the next turn launches on that model", async () => {
  const { session, launches } = await createSession();

  await session.setModel?.("claude-sonnet-5-6");
  expect(launches).toHaveLength(0);
  expect((await session.getRuntimeInfo()).model).toBe("claude-sonnet-5-6");

  await runTurn(session);
  expect(launches).toHaveLength(1);
  expect(launches[0].input.options.model).toBe("claude-sonnet-5-6");
  expect(launches[0].modelsSet).toEqual([]);
});

test("a model switch with a process running goes to that process", async () => {
  const { session, launches } = await createSession();
  await runTurn(session);

  await session.setModel?.("claude-sonnet-5-6");
  expect(launches).toHaveLength(1);
  expect(launches[0].modelsSet).toEqual(["claude-sonnet-5-6"]);
});

test("with no process, only a changed mode starts one", async () => {
  const { session, launches } = await createSession();

  await session.setMode("acceptEdits");
  expect(launches).toHaveLength(0);

  await session.setMode("plan");
  expect(launches).toHaveLength(1);
  expect(launches[0].input.options.permissionMode).toBe("plan");
});

test("a model, mode and thinking change with no process costs one launch", async () => {
  const { session, launches } = await createSession();

  await session.setModel?.("claude-sonnet-5-6");
  await session.setMode("acceptEdits");
  await session.setThinkingOption?.("medium");
  expect(launches).toHaveLength(0);

  await runTurn(session);
  // The first launch already carries the new thinking level, so the second turn reuses it.
  await runTurn(session);
  expect(launches).toHaveLength(1);
  expect(launches[0].input.options).toMatchObject({
    model: "claude-sonnet-5-6",
    permissionMode: "acceptEdits",
    effort: "medium",
  });
});
