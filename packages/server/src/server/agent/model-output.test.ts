// PATCH(model-output)
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { AgentSnapshotPayloadSchema } from "@getpaseo/protocol/messages";
import { expect, onTestFinished, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { attachAgentStoragePersistence } from "../persistence-hooks.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { AgentManager } from "./agent-manager.js";
import { toAgentPayload, toStoredAgentRecord } from "./agent-projections.js";
import { CodexModelOutput } from "./model-output.js";
import { wrapSessionProvider } from "./provider-registry.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import { claudeProjectDirSync } from "./providers/claude/project-dir.js";
import type { ClaudeQueryFactory } from "./providers/claude/query.js";
import { CodexAppServerAgentSession } from "./providers/codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  fakeCodexThreadHistory,
  waitForNextEvent,
  waitForTimelineToolCall,
} from "./providers/codex/test-utils/fake-app-server.js";

const threadId = "thread-1";
const turnId = "fake-turn-1";
const assistant = "item/agentMessage/delta";
const reasoning = "item/reasoning/summaryTextDelta";

async function fixture(
  handlers: Parameters<typeof createFakeCodexAppServer>[0] = {},
  labels?: Record<string, string>,
) {
  const cwd = await mkdtemp(join(tmpdir(), "model-output-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const server = createFakeCodexAppServer({
    ...fakeCodexThreadHistory({
      [threadId]: {
        historyMode: "paginated",
        turns: [{ id: turnId, items: [{ id: "old", type: "agentMessage", text: "History" }] }],
      },
    }),
    ...handlers,
  });
  const logger = createTestLogger();
  const client = createTestAgentClient("codex");
  client.createSession = async (config) => {
    const codex = new CodexAppServerAgentSession(config, null, logger, async () => server.child, {
      codexHome: cwd,
      environment: {},
    });
    await codex.connect();
    return wrapSessionProvider("codex", codex);
  };
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    now: new Date("2026-12-12T00:00:00.000Z"),
  });
  const manager = new AgentManager({ clients: { codex: client }, logger });
  onTestFinished(async () => {
    vi.useRealTimers();
    for (const live of manager.listAgents()) await manager.closeAgent(live.id);
    server.assertNoErrors();
  });
  const agent = await manager.createAgent(
    { provider: "codex", cwd, modeId: "full-access", model: "gpt-5.4" },
    undefined,
    { workspaceId: undefined, labels },
  );
  if (!agent.session) throw new Error("Missing fake session");
  const { id, session } = agent;

  async function start(nativeId: string) {
    const stream = manager.streamAgent(id, "Synthetic prompt");
    expect((await stream.next()).value).toMatchObject({ type: "turn_started" });
    const started = waitForNextEvent(session, "turn_started");
    server.startsTurn({ threadId, turnId: nativeId });
    await started;
    return stream;
  }

  function snapshot() {
    return AgentSnapshotPayloadSchema.parse(toAgentPayload(manager.getAgent(id)!)).activeTurn;
  }

  function send(method: string, params: Record<string, unknown>) {
    server.child.stdout.write(JSON.stringify({ method, params }) + "\n");
  }

  const stream = await start(turnId);
  return { manager, id, session, server, stream, start, snapshot, send };
}

// PATCH(model-output)
test("only model output ticks bypass the storage subscriber", async () => {
  const { manager, id, session, send, server, stream } = await fixture();
  await vi.advanceTimersByTimeAsync(0);
  const applySnapshot = vi.fn(async () => {});
  // Exercise the hook even with a source that forwards ticks to every listener.
  const detach = attachAgentStoragePersistence(
    createTestLogger(),
    {
      subscribe: (callback) => manager.subscribe(callback, { includeModelOutputTicks: true }),
    },
    { applySnapshot },
  );
  applySnapshot.mockClear();
  manager.notifyAgentState(id);
  expect(applySnapshot).toHaveBeenCalledTimes(1);
  await manager.setTitle(id, "Working"); // Ordinary persist: false event.
  expect(applySnapshot).toHaveBeenCalledTimes(2);

  const output = waitForNextEvent(session, "timeline", ({ item }) => item.type === "reasoning");
  send(reasoning, { threadId, turnId, itemId: "thought", delta: "Plan" });
  await output;
  applySnapshot.mockClear();
  const ordinary = vi.fn();
  const stop = manager.subscribe(
    (event) => {
      if (event.type === "agent_state") ordinary();
    },
    { replayState: false },
  );
  const states = vi.fn();
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state") states(event.agent);
    },
    { agentId: id, replayState: false, includeModelOutputTicks: true },
  );
  await vi.advanceTimersByTimeAsync(5_000);
  expect(ordinary).not.toHaveBeenCalled();
  stop();
  expect(states).toHaveBeenCalledTimes(1);
  expect(states.mock.calls[0][0]).not.toHaveProperty("modelOutputTick");
  expect(applySnapshot).not.toHaveBeenCalled();
  const agent = manager.getAgent(id)!;
  expect(toAgentPayload(agent)).not.toHaveProperty("modelOutputTick");
  expect(toStoredAgentRecord(agent)).not.toHaveProperty("modelOutputTick");
  unsubscribe();
  detach();
  server.completeTurn();
  await Array.fromAsync(stream);
});

test("a delegated Codex agent retains output through a long tool and history replay", async () => {
  const { manager, id, session, server, stream, start, snapshot, send } = await fixture(
    {},
    { [PARENT_AGENT_ID_LABEL]: "parent" },
  );
  const first = snapshot();
  expect(first?.lastModelOutputAt).toBeNull();
  const updates: Array<string | null | undefined> = [];
  function subscribe() {
    return manager.subscribe(
      (event) => {
        if (event.type === "agent_state") {
          updates.push(toAgentPayload(event.agent).activeTurn?.lastModelOutputAt);
        }
      },
      { agentId: id, includeModelOutputTicks: true },
    );
  }
  await vi.advanceTimersByTimeAsync(0);
  const disconnect = subscribe();
  const at = "2026-12-12T00:01:00.000Z";
  vi.setSystemTime(new Date(at));
  const output = waitForNextEvent(session, "timeline", ({ item }) => item.type === "reasoning");
  send(reasoning, { threadId, turnId, itemId: "thought", delta: "Plan" });
  await output;
  expect(snapshot()).toEqual({ ...first, lastModelOutputAt: at });
  await vi.advanceTimersByTimeAsync(100);
  const second = waitForNextEvent(session, "timeline", ({ item }) => item.type === "reasoning");
  send(reasoning, { threadId, turnId, itemId: "thought", delta: " ahead" });
  await second;
  const latest = "2026-12-12T00:01:00.100Z";
  expect(snapshot()?.lastModelOutputAt).toBe(latest);
  expect(updates).toEqual([null]);
  await vi.advanceTimersByTimeAsync(4_900);
  expect(updates).toEqual([null, latest]);
  disconnect();

  const later = "2026-12-12T00:01:10.000Z";
  vi.setSystemTime(new Date(later));
  const message = waitForNextEvent(
    session,
    "timeline",
    ({ item }) => item.type === "assistant_message",
  );
  send(assistant, { threadId, turnId, itemId: "reply", delta: "Working" });
  await message;
  const running = waitForTimelineToolCall(session, "tool");
  server.startsTerminalCommand({ threadId, turnId, itemId: "tool", command: "build" });
  await running;
  await vi.advanceTimersByTimeAsync(600_000);
  const finished = waitForTimelineToolCall(session, "tool");
  server.completesCommand({ threadId, callId: "tool", command: "build", output: "Finished" });
  await finished;
  const history = await Array.fromAsync(session.streamHistory());
  expect(history).toContainEqual(
    expect.objectContaining({
      type: "timeline",
      item: expect.objectContaining({ type: "assistant_message", text: "History" }),
    }),
  );
  const stop = subscribe();
  expect(updates).toEqual([null, latest, later]);
  expect(snapshot()).toEqual({ ...first, lastModelOutputAt: later });
  const live = manager.getAgent(id)!;
  expect(toStoredAgentRecord(live)).not.toHaveProperty("lastModelOutputAt");
  expect(live.labels[PARENT_AGENT_ID_LABEL]).toBe("parent");
  stop();

  server.completeTurn();
  await Array.fromAsync(stream);
  expect(snapshot()).toBeNull();
  const next = await start("fake-turn-2");
  expect(snapshot()?.turnId).not.toBe(first?.turnId);
  expect(snapshot()?.lastModelOutputAt).toBeNull();
  const stale = waitForNextEvent(
    session,
    "timeline",
    ({ item }) => item.type === "assistant_message",
  );
  send(assistant, { threadId, turnId, itemId: "late", delta: "Late" });
  await stale;
  expect(snapshot()?.lastModelOutputAt).toBeNull();
  const stopNext = subscribe();
  const current = waitForNextEvent(session, "timeline", ({ item }) => item.type === "reasoning");
  send(reasoning, { threadId, turnId: "fake-turn-2", itemId: "thought2", delta: "Next" });
  await current;
  expect(snapshot()?.lastModelOutputAt).toBe(new Date().toISOString());
  server.completeTurn();
  await Array.fromAsync(next);
  const count = updates.length;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(updates).toHaveLength(count);
  stopNext();
});

test("only explicit live root deltas count, even when a completed item produces text", async () => {
  const { session, server, stream, snapshot, send } = await fixture();
  const delta = { threadId, turnId, itemId: "message", delta: "Text" };
  const prompt = { type: "userMessage", id: "user", content: [{ type: "text", text: "Prompt" }] };
  send("item/started", { threadId, turnId, item: prompt });
  send("item/completed", { threadId, turnId, item: prompt });
  server.startsSubAgent({ threadId: "child", callId: "spawn", agentPath: "/root/child" });
  send(assistant, { ...delta, threadId: "child" });
  send(reasoning, { ...delta, threadId: "unknown" });
  send(assistant, { ...delta, threadId: undefined });
  send(reasoning, { ...delta, turnId: undefined });
  send(assistant, { ...delta, turnId: "stale" });
  send(reasoning, { ...delta, delta: "" });
  send(assistant, { ...delta, delta: "   " });
  send("item/fileChange/outputDelta", delta);
  server.reportsTurnError({ threadId, turnId, message: "Disconnected", willRetry: true });
  const completed = waitForNextEvent(
    session,
    "timeline",
    ({ item }) => item.type === "assistant_message" && item.text === "Complete",
  );
  server.says({ threadId, text: "Complete" });
  await completed;
  expect(snapshot()?.lastModelOutputAt).toBeNull();
  server.completeTurn();
  await Array.fromAsync(stream);
});

// PATCH(model-output)
test("a delegated Claude snapshot ignores a resumed transcript and tracks live output", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "claude-output-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const sessionId = "resumed";
  const project = claudeProjectDirSync(cwd, { configDir: cwd });
  await mkdir(project, { recursive: true });
  await writeFile(
    join(project, sessionId + ".jsonl"),
    JSON.stringify({
      type: "assistant",
      uuid: "previous",
      message: { id: "old", content: [{ type: "text", text: "History" }] },
    }) + "\n",
  );

  const replayed = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const logger = createTestLogger();
  const claude = new ClaudeAgentClient({
    logger,
    resolveBinary: async () => "/test/claude",
    resolveVersion: async () => "2.1.292",
    queryFactory: ({ prompt }) => {
      const root = { type: "stream_event", session_id: sessionId, parent_tool_use_id: null };
      const block = {
        ...root,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
      };
      const messages = (async function* () {
        if (typeof prompt === "string") throw new Error("Expected streaming input");
        for await (const input of prompt) {
          yield {
            type: "system",
            subtype: "init",
            session_id: sessionId,
            permissionMode: "default",
          };
          yield { ...root, event: { type: "message_start", message: { id: "old" } } };
          yield block;
          replayed.resolve();
          await ready.promise;
          yield {
            ...root,
            user_message_uuid: input.uuid,
            event: { type: "message_start", message: { id: "live" } },
          };
          yield block;
          received.resolve();
          await finish.promise;
          yield { type: "result", subtype: "success", total_cost_usd: 0 };
        }
      })();
      return Object.assign(messages, {
        close: () => {
          ready.resolve();
          finish.resolve();
        },
        supportedCommands: async () => [],
        interrupt: async () => {},
      }) as ReturnType<ClaudeQueryFactory>;
    },
  });
  const client = createTestAgentClient("claude");
  client.createSession = async (config) =>
    wrapSessionProvider(
      "claude",
      await claude.resumeSession({ provider: "claude", sessionId }, config, {
        env: { CLAUDE_CONFIG_DIR: cwd },
      }),
    );
  const manager = new AgentManager({ clients: { claude: client }, logger });
  const { id, session } = await manager.createAgent({ provider: "claude", cwd }, undefined, {
    workspaceId: undefined,
    labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
  });
  onTestFinished(() => manager.closeAgent(id));
  if (!session) throw new Error("Missing Claude session");
  const snapshot = () => AgentSnapshotPayloadSchema.parse(toAgentPayload(manager.getAgent(id)!));
  const stream = manager.streamAgent(id, "Go");
  expect((await stream.next()).value).toMatchObject({ type: "turn_started" });
  await replayed.promise;
  const replay = await Array.fromAsync(session.streamHistory());
  expect(replay).toContainEqual(
    expect.objectContaining({ item: expect.objectContaining({ text: "History" }) }),
  );
  expect(snapshot().labels[PARENT_AGENT_ID_LABEL]).toBe("parent");
  expect(snapshot().activeTurn?.lastModelOutputAt).toBeNull();
  ready.resolve();
  await received.promise;
  expect(snapshot().activeTurn?.lastModelOutputAt).toEqual(expect.stringMatching(/Z$/));
  finish.resolve();
  await Array.fromAsync(stream);
  expect(snapshot().activeTurn).toBeNull();
});

// PATCH(model-output)
test("a Codex wake-up only credits its own native turn", async () => {
  const { manager, id, session, server, stream, snapshot, send } = await fixture();
  const first = snapshot();
  server.completeTurn();
  await Array.fromAsync(stream);

  const started = new Promise<void>((resolve) => {
    const stop = manager.subscribe(
      (event) => {
        if (event.type === "agent_state" && event.agent.lifecycle === "running") {
          stop();
          resolve();
        }
      },
      { agentId: id, replayState: false },
    );
  });
  server.startsTurn({ threadId, turnId: "wake" });
  await started;
  expect(snapshot()?.turnId).not.toBe(first?.turnId);
  expect(snapshot()?.lastModelOutputAt).toBeNull();

  async function think(native: string) {
    const output = waitForNextEvent(session, "timeline", ({ item }) => item.type === "reasoning");
    send(reasoning, { threadId, turnId: native, itemId: native, delta: "Plan" });
    await output;
  }
  await think(turnId);
  expect(snapshot()?.lastModelOutputAt).toBeNull();
  await think("wake");
  expect(snapshot()?.lastModelOutputAt).toBe(new Date().toISOString());
  const done = waitForNextEvent(session, "turn_completed");
  server.completeTurn();
  await done;
});

test("a native start with no reply ID cannot attribute even a stamped delta", async () => {
  const { session, server, stream, snapshot, send } = await fixture({ "turn/start": () => ({}) });
  expect(snapshot()).toHaveProperty("turnId");
  expect(snapshot()).not.toHaveProperty("lastModelOutputAt");
  const output = waitForNextEvent(session, "timeline", ({ item }) => item.type === "reasoning");
  send(reasoning, { threadId, turnId, itemId: "summary", delta: "Plan" });
  await output;
  expect(snapshot()).not.toHaveProperty("lastModelOutputAt");
  server.completeTurn();
  await Array.fromAsync(stream);
});

test("an early delta keeps its receipt time only for the confirmed request", () => {
  const tracker = new CodexModelOutput("foreground", threadId);
  const params = { threadId, turnId, itemId: "first", delta: "Text" };
  const receipt = {
    method: assistant,
    params,
    receivedAt: 10,
    foregroundId: "foreground",
    currentTurnId: null,
  };
  tracker.observe(receipt);
  tracker.observe({ ...receipt, receivedAt: 11, params: { ...params, turnId: "stale" } });
  const notify = vi.fn();
  expect(tracker.watch("foreground", notify)).toBeUndefined();
  tracker.accept(turnId, null);
  expect(tracker.watch("other", notify)).toBeUndefined();
  expect(tracker.watch("foreground", notify)).toBe(10);
  tracker.observe({ ...receipt, receivedAt: 12, foregroundId: "other" });
  tracker.observe({ ...receipt, receivedAt: 13, currentTurnId: "other" });
  expect(notify).not.toHaveBeenCalled();
  tracker.observe({ ...receipt, method: "item/reasoning/textDelta", receivedAt: 14 });
  expect(notify).toHaveBeenCalledExactlyOnceWith(14);
});
