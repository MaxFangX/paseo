// PATCH(native-fork): fork-only module.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSnapshotPayload, CreateAgentRequestMessage } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager, type ManagedAgent } from "./agent-manager.js";
import type {
  AgentCapabilityFlags,
  AgentClient,
  AgentPersistenceHandle,
  AgentProvider,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentTimelineItem,
  ForkConversationInput,
} from "./agent-sdk-types.js";
import { AgentStorage } from "./agent-storage.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import {
  buildAgentForkNativeResponse,
  createForkedAgent,
  forkAgentNatively,
  resolveForkedAgentPrompt,
  resolveForkTurnUserMessageId,
  type CreateForkedAgentDeps,
  type NativeForkDeps,
} from "./native-fork.js";

const EPOCH = "epoch-1";
const CAPABILITIES: AgentCapabilityFlags = {};

function row(
  seq: number,
  item: AgentTimelineItem,
  extra: { providerMessageId?: string } = {},
): AgentTimelineRow {
  return { seq, timestamp: "2026-10-03T00:00:00.000Z", item, ...extra };
}

/** Two answered turns; the first prompt was submitted locally, the second came from history. */
function twoTurnRows(): AgentTimelineRow[] {
  return [
    row(
      1,
      { type: "user_message", text: "first", messageId: "client-1", clientMessageId: "client-1" },
      { providerMessageId: "provider-user-1" },
    ),
    row(2, { type: "assistant_message", text: "reply 1", messageId: "msg-1" }),
    row(3, { type: "user_message", text: "second", messageId: "provider-user-2" }),
    row(4, { type: "assistant_message", text: "reply 2", messageId: "msg-2" }),
  ];
}

describe("resolveForkTurnUserMessageId", () => {
  test("maps a cursor to the provider id of the turn's user message", () => {
    const rows = twoTurnRows();
    const resolve = (seq: number) =>
      resolveForkTurnUserMessageId({
        rows,
        timelineEpoch: EPOCH,
        boundary: { boundaryCursor: { epoch: EPOCH, seq } },
      });

    expect(resolve(2)).toBe("provider-user-1");
    expect(resolve(4)).toBe("provider-user-2");
  });

  test("maps an assistant message id to the turn's user message", () => {
    expect(
      resolveForkTurnUserMessageId({
        rows: twoTurnRows(),
        timelineEpoch: EPOCH,
        boundary: { boundaryMessageId: "msg-1" },
      }),
    ).toBe("provider-user-1");
  });

  test("rejects a cursor from another timeline epoch", () => {
    expect(() =>
      resolveForkTurnUserMessageId({
        rows: twoTurnRows(),
        timelineEpoch: EPOCH,
        boundary: { boundaryCursor: { epoch: "stale", seq: 2 } },
      }),
    ).toThrow(/no longer available/);
  });

  test("rejects an assistant message that is no longer in the timeline", () => {
    expect(() =>
      resolveForkTurnUserMessageId({
        rows: twoTurnRows(),
        timelineEpoch: EPOCH,
        boundary: { boundaryMessageId: "msg-gone" },
      }),
    ).toThrow(/no longer available/);
  });

  test("rejects a submitted prompt the provider has not acknowledged", () => {
    const rows = [
      row(1, { type: "user_message", text: "first", messageId: "c-1", clientMessageId: "c-1" }),
      row(2, { type: "assistant_message", text: "reply", messageId: "msg-1" }),
    ];
    expect(() =>
      resolveForkTurnUserMessageId({
        rows,
        timelineEpoch: EPOCH,
        boundary: { boundaryMessageId: "msg-1" },
      }),
    ).toThrow(/acknowledges the submitted prompt/);
  });
});

/** One answered turn of provider history. */
function turn(index: number): AgentTimelineItem[] {
  return [
    { type: "user_message", text: `prompt ${index}`, messageId: `user-${index}` },
    { type: "assistant_message", text: `reply ${index}`, messageId: `msg-${index}` },
  ];
}

/**
 * A session whose provider history is `histories[sessionId]`; it forks by keeping turns, or all
 * of it when no turn is named.
 */
class ForkableSession implements AgentSession {
  readonly provider: AgentProvider = "codex";
  readonly capabilities = CAPABILITIES;
  readonly forkConversation?: (input: ForkConversationInput) => Promise<AgentPersistenceHandle>;

  constructor(
    readonly id: string,
    readonly config: AgentSessionConfig,
    private readonly client: ForkableClient,
  ) {
    if (client.forkable) {
      this.forkConversation = async (input) => this.fork(input);
    }
  }

  private async fork(input: ForkConversationInput): Promise<AgentPersistenceHandle> {
    this.client.forks.push(input);
    const history = this.client.histories.get(this.id) ?? [];
    const end = history.findIndex(
      (item) => item.type === "user_message" && item.messageId === input.userMessageId,
    );
    const forkedId = `forked-${this.client.forks.length}`;
    this.client.histories.set(
      forkedId,
      input.userMessageId === undefined ? [...history] : history.slice(0, end + 2),
    );
    return { ...this.describePersistence(), sessionId: forkedId, nativeHandle: forkedId };
  }

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }
  async startTurn(): Promise<{ turnId: string }> {
    return { turnId: "turn-1" };
  }
  subscribe(_callback: (event: AgentStreamEvent) => void): () => void {
    return () => undefined;
  }
  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    for (const item of this.client.histories.get(this.id) ?? []) {
      yield { type: "timeline", provider: this.provider, item };
    }
  }
  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.id, model: null, modeId: null };
  }
  async getAvailableModes() {
    return [];
  }
  async getCurrentMode() {
    return null;
  }
  async setMode(): Promise<void> {}
  getPendingPermissions() {
    return [];
  }
  async respondToPermission(): Promise<void> {}
  describePersistence(): AgentPersistenceHandle {
    return { provider: this.provider, sessionId: this.id, metadata: { ...this.config } };
  }
  async interrupt(): Promise<void> {}
  async close(): Promise<void> {}
}

class ForkableClient implements AgentClient {
  readonly provider: AgentProvider = "codex";
  readonly capabilities = CAPABILITIES;
  readonly histories = new Map<string, AgentTimelineItem[]>();
  readonly forks: ForkConversationInput[] = [];

  constructor(readonly forkable = true) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }
  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    return new ForkableSession(randomUUID(), config, this);
  }
  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    const config = { ...(handle.metadata as AgentSessionConfig), ...overrides };
    return new ForkableSession(handle.sessionId, config, this);
  }
  async fetchCatalog() {
    return { models: [], modes: [] };
  }
}

interface Fixture {
  client: ForkableClient;
  manager: AgentManager;
  source: ManagedAgent;
  forwarded: string[];
  deps: NativeForkDeps;
}

let root: string;
let fixtures: Fixture[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "native-fork-"));
  fixtures = [];
});

afterEach(async () => {
  for (const { manager } of fixtures) {
    for (const agent of manager.listAgents()) {
      await manager.closeAgent(agent.id).catch(() => undefined);
    }
  }
  rmSync(root, { recursive: true, force: true });
});

/** A manager holding a source agent in workspace ws-1 with two answered turns of history. */
async function sourceWithTwoTurns(options: { forkable?: boolean } = {}): Promise<Fixture> {
  const logger = createTestLogger();
  const client = new ForkableClient(options.forkable);
  const agentStorage = new AgentStorage(path.join(root, `agents-${fixtures.length}`), logger);
  await agentStorage.initialize();
  const manager = new AgentManager({ clients: { codex: client }, registry: agentStorage, logger });
  client.histories.set("source-session", [...turn(1), ...turn(2)]);
  const source = await manager.resumeAgentFromPersistence(
    { provider: "codex", sessionId: "source-session", metadata: { provider: "codex", cwd: root } },
    undefined,
    undefined,
    { workspaceId: "ws-1" },
  );
  const forwarded: string[] = [];
  const deps: NativeForkDeps = {
    agentManager: manager,
    agentStorage,
    agentUpdates: {
      forwardLiveAgent: async (agent) => {
        forwarded.push(agent.id);
      },
    },
    logger,
    timelineEpoch: (timeline) => timeline.epoch,
  };
  const fixture = { client, manager, source, forwarded, deps };
  fixtures.push(fixture);
  return fixture;
}

async function timelineItems(manager: AgentManager, agentId: string) {
  const timeline = await manager.fetchTimeline(agentId, { direction: "tail", limit: 0 });
  return timeline.rows.map((entry) => entry.item);
}

describe("forkAgentNatively", () => {
  test("forks the provider session and imports the copy's own history", async () => {
    const { client, manager, source, forwarded, deps } = await sourceWithTwoTurns();

    const forked = await forkAgentNatively({
      agentId: source.id,
      boundary: { boundaryMessageId: "msg-1" },
      deps,
    });

    expect(client.forks).toEqual([{ userMessageId: "user-1" }]);
    expect(forked).toMatchObject({ workspaceId: "ws-1", persistence: { sessionId: "forked-1" } });
    expect(forked?.id).not.toBe(source.id);
    expect(forwarded).toEqual([forked?.id]);
    expect(await timelineItems(manager, forked!.id)).toEqual(turn(1));
    expect(await timelineItems(manager, source.id)).toEqual([...turn(1), ...turn(2)]);
  });

  test("forks at a timeline cursor", async () => {
    const { client, manager, source, deps } = await sourceWithTwoTurns();
    const timeline = await manager.fetchTimeline(source.id, { direction: "tail", limit: 0 });
    const reply = timeline.rows.find((entry) => entry.item.type === "assistant_message");

    await forkAgentNatively({
      agentId: source.id,
      boundary: { boundaryCursor: { epoch: timeline.epoch, seq: reply!.seqEnd } },
      deps,
    });

    expect(client.forks).toEqual([{ userMessageId: "user-1" }]);
  });

  test("forks the session as it stands when no turn is named", async () => {
    const { client, manager, source, deps } = await sourceWithTwoTurns();

    const forked = await forkAgentNatively({ agentId: source.id, boundary: {}, deps });

    expect(client.forks).toEqual([{ userMessageId: undefined }]);
    expect(await timelineItems(manager, forked!.id)).toEqual([...turn(1), ...turn(2)]);
  });

  test("declines a provider without native forking", async () => {
    const { source, deps } = await sourceWithTwoTurns({ forkable: false });

    await expect(
      forkAgentNatively({ agentId: source.id, boundary: { boundaryMessageId: "msg-1" }, deps }),
    ).resolves.toBeNull();
  });

  test("forks a busy agent without touching its run", async () => {
    const { client, manager, source, deps } = await sourceWithTwoTurns();
    const run = manager.streamAgent(source.id, "work");
    void (async () => {
      for await (const _event of run) {
      }
    })().catch(() => undefined);
    expect(manager.hasInFlightRun(source.id)).toBe(true);

    const forked = await forkAgentNatively({ agentId: source.id, boundary: {}, deps });

    expect(client.forks).toEqual([{ userMessageId: undefined }]);
    expect(forked).not.toBeNull();
    expect(manager.hasInFlightRun(source.id)).toBe(true);
  });
});

describe("buildAgentForkNativeResponse", () => {
  function request(boundaryMessageId: string, agentId: string) {
    return {
      type: "agent.fork_native.request" as const,
      agentId,
      requestId: "req-1",
      boundaryMessageId,
    };
  }

  function payloadOf(agent: ManagedAgent): AgentSnapshotPayload {
    return { id: agent.id } as AgentSnapshotPayload;
  }

  test("answers with the forked agent", async () => {
    const { source, deps } = await sourceWithTwoTurns();

    const payload = await buildAgentForkNativeResponse(
      { ...deps, buildAgentPayload: async (agent) => payloadOf(agent) },
      request("msg-2", source.id),
    );

    expect(payload).toMatchObject({ requestId: "req-1", agentId: source.id, error: null });
    expect(payload.agent?.id).toBeDefined();
    expect(payload.agent?.id).not.toBe(source.id);
  });

  test("answers a declined fork with neither agent nor error", async () => {
    const { source, deps } = await sourceWithTwoTurns({ forkable: false });

    await expect(
      buildAgentForkNativeResponse(
        { ...deps, buildAgentPayload: async (agent) => payloadOf(agent) },
        request("msg-1", source.id),
      ),
    ).resolves.toEqual({ requestId: "req-1", agentId: source.id, agent: null, error: null });
  });

  test("reports a failed fork as an error, not a fallback", async () => {
    const { source, deps } = await sourceWithTwoTurns();

    const payload = await buildAgentForkNativeResponse(
      { ...deps, buildAgentPayload: async (agent) => payloadOf(agent) },
      request("msg-gone", source.id),
    );

    expect(payload.agent).toBeNull();
    expect(payload.error).toMatch(/no longer available/);
  });
});

describe("forkAgentNatively into another workspace", () => {
  test("forks into the target's directory and workspace under the given id", async () => {
    const { client, manager, source, deps } = await sourceWithTwoTurns();
    const targetCwd = mkdtempSync(path.join(root, "target-"));
    const forkedAgentId = randomUUID();

    const forked = await forkAgentNatively({
      agentId: source.id,
      boundary: { boundaryMessageId: "msg-1" },
      deps,
      target: { workspaceId: "ws-2", config: { provider: "codex", cwd: targetCwd } },
      forkedAgentId,
    });

    expect(client.forks).toEqual([{ userMessageId: "user-1", cwd: targetCwd }]);
    expect(forked).toMatchObject({ id: forkedAgentId, workspaceId: "ws-2", cwd: targetCwd });
    expect(await timelineItems(manager, forkedAgentId)).toEqual(turn(1));
  });

  test("declines a target on another provider", async () => {
    const { client, source, deps } = await sourceWithTwoTurns();

    await expect(
      forkAgentNatively({
        agentId: source.id,
        boundary: { boundaryMessageId: "msg-1" },
        deps,
        target: { workspaceId: "ws-2", config: { provider: "claude", cwd: root } },
      }),
    ).resolves.toBeNull();
    expect(client.forks).toEqual([]);
  });
});

const chatHistory = {
  type: "text" as const,
  mimeType: "text/plain" as const,
  contextKind: "chat_history",
  title: "Chat history",
  text: "<chat-history-summary>...</chat-history-summary>",
};

describe("resolveForkedAgentPrompt", () => {
  const logger = createTestLogger();

  test("drops the chat-history attachment the copy already embodies", async () => {
    await expect(
      resolveForkedAgentPrompt({
        request: { initialPrompt: "continue", attachments: [chatHistory] },
        logger,
      }),
    ).resolves.toEqual({ prompt: "continue", uploadedImages: [] });
  });

  test("keeps other attachments and images", async () => {
    const image = { data: "aGk=", mimeType: "image/png" };
    const note = { ...chatHistory, contextKind: "note", title: "Note", text: "keep me" };
    const resolved = await resolveForkedAgentPrompt({
      request: { initialPrompt: "look", images: [image], attachments: [chatHistory, note] },
      logger,
    });
    expect(resolved?.prompt).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "text", text: "keep me" }),
        expect.objectContaining({ type: "image", data: "aGk=" }),
      ]),
    );
    expect(JSON.stringify(resolved?.prompt)).not.toContain("chat-history-summary");
  });

  test("is null when only the chat history was sent", async () => {
    await expect(
      resolveForkedAgentPrompt({
        request: { initialPrompt: "  ", attachments: [chatHistory] },
        logger,
      }),
    ).resolves.toBeNull();
    await expect(resolveForkedAgentPrompt({ request: {}, logger })).resolves.toBeNull();
  });
});

describe("createForkedAgent", () => {
  interface CreateHarness {
    deps: CreateForkedAgentDeps;
    events: string[];
    prompts: Array<{ agentId: string; prompt: unknown; clientMessageId: string | undefined }>;
  }

  function withCreateDeps(
    fixture: Fixture,
    options: { directoryExists?: boolean; promptFails?: boolean } = {},
  ): CreateHarness {
    const events: string[] = [];
    const prompts: CreateHarness["prompts"] = [];
    return {
      events,
      prompts,
      deps: {
        ...fixture.deps,
        buildAgentPayload: async (agent) => ({ id: agent.id }) as AgentSnapshotPayload,
        isDirectory: async () => options.directoryExists ?? true,
        startInitialPrompt: async ({ agent, prompt, clientMessageId }) => {
          events.push("prompt");
          if (options.promptFails) throw new Error("provider refused the prompt");
          prompts.push({ agentId: agent.id, prompt: prompt.prompt, clientMessageId });
          return agent;
        },
      },
    };
  }

  function request(
    source: ManagedAgent,
    overrides: Partial<CreateAgentRequestMessage> = {},
  ): CreateAgentRequestMessage {
    return {
      type: "create_agent_request",
      requestId: "req-1",
      config: { provider: "codex", cwd: root },
      workspaceId: "ws-2",
      labels: {},
      initialPrompt: "continue",
      clientMessageId: "draft-1:initial-message",
      attachments: [chatHistory],
      forkFrom: { agentId: source.id, boundaryMessageId: "msg-1" },
      ...overrides,
    };
  }

  test("forks into the request's workspace under its id, then prompts without the attachment", async () => {
    const fixture = await sourceWithTwoTurns();
    const created = withCreateDeps(fixture);
    const agentId = randomUUID();

    const result = await createForkedAgent({
      deps: created.deps,
      request: request(fixture.source),
      agentId,
      onReady: async () => {
        created.events.push("ready");
      },
    });

    expect(result).toEqual({ agent: { id: agentId }, initialPromptStarted: true });
    expect(fixture.client.forks).toEqual([{ userMessageId: "user-1", cwd: root }]);
    expect(fixture.manager.getAgent(agentId)?.workspaceId).toBe("ws-2");
    expect(created.events).toEqual(["ready", "prompt"]);
    expect(created.prompts).toEqual([
      { agentId, prompt: "continue", clientMessageId: "draft-1:initial-message" },
    ]);
  });

  test("declines a request without a source, a workspace, or an existing directory", async () => {
    const fixture = await sourceWithTwoTurns();
    const { source } = fixture;

    await expect(
      createForkedAgent({
        deps: withCreateDeps(fixture).deps,
        request: request(source, { forkFrom: undefined }),
      }),
    ).resolves.toBeNull();
    await expect(
      createForkedAgent({
        deps: withCreateDeps(fixture).deps,
        request: request(source, { workspaceId: undefined }),
      }),
    ).resolves.toBeNull();
    await expect(
      createForkedAgent({
        deps: withCreateDeps(fixture, { directoryExists: false }).deps,
        request: request(source),
      }),
    ).resolves.toBeNull();
    expect(fixture.client.forks).toEqual([]);
  });

  test("forks the source as it stands when the request names no turn", async () => {
    const fixture = await sourceWithTwoTurns();

    const result = await createForkedAgent({
      deps: withCreateDeps(fixture).deps,
      request: request(fixture.source, { forkFrom: { agentId: fixture.source.id } }),
    });

    expect(result?.initialPromptStarted).toBe(true);
    expect(fixture.client.forks).toEqual([{ userMessageId: undefined, cwd: root }]);
  });

  test("falls back when the fork fails before an agent is registered", async () => {
    const fixture = await sourceWithTwoTurns();
    const created = withCreateDeps(fixture);

    await expect(
      createForkedAgent({
        deps: created.deps,
        request: request(fixture.source, {
          forkFrom: { agentId: fixture.source.id, boundaryMessageId: "msg-gone" },
        }),
      }),
    ).resolves.toBeNull();
    expect(fixture.manager.listAgents().map((agent) => agent.id)).toEqual([fixture.source.id]);
    expect(created.prompts).toEqual([]);
  });

  test("keeps the fork when its first prompt fails", async () => {
    const fixture = await sourceWithTwoTurns();
    const agentId = randomUUID();

    const result = await createForkedAgent({
      deps: withCreateDeps(fixture, { promptFails: true }).deps,
      request: request(fixture.source),
      agentId,
    });

    expect(result).toEqual({ agent: { id: agentId }, initialPromptStarted: false });
    expect(fixture.manager.getAgent(agentId)).toBeDefined();
  });
});
