// PATCH(deferred-provider-switch): fork-only module.
import {
  DEFERRED_PROVIDER_SWITCH_KEY,
  readDeferredProviderSwitch,
  type DeferredProviderSwitchTarget,
} from "@getpaseo/protocol/deferred-provider-switch";
import type { StoredSchedule } from "@getpaseo/protocol/schedule/types";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { ScheduleService } from "../schedule/service.js";
import {
  createTestAgentClients,
  type TestAgentClientOptions,
} from "../test-utils/fake-agent-client.js";
import { AgentManager } from "./agent-manager.js";
import { sendPreparedPromptToAgent } from "./agent-prompt.js";
import type { AgentPromptInput } from "./agent-sdk-types.js";
import { AgentStorage } from "./agent-storage.js";
import {
  buildSetDeferredSwitchResponse,
  dispatchDeferredProviderSwitch,
} from "./deferred-provider-switch.js";
import { renderProviderPromptText } from "./provider-switch/index.js";
import { buildProviderRegistry } from "./provider-registry.js";
import { runQueuedProviderSwitch, startProviderSwitchTurn } from "./provider-switch-turn.js";
import { createStoredAgentTimeline } from "./timeline/index.js";
import { openTestTimelineDatabase } from "./timeline/testing.js";

const TO_CODEX: DeferredProviderSwitchTarget = {
  provider: "codex",
  model: "gpt-5.4",
  thinkingOptionId: "high",
  modeId: "bypassPermissions",
};

function createHarness(options: TestAgentClientOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-deferred-switch-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const logger = createTestLogger();
  const timeline = createStoredAgentTimeline(openTestTimelineDatabase());
  const storage = new AgentStorage(join(dir, "agents"), logger);
  const prompts: Array<{ provider: string; text: string }> = [];
  const definitions = buildProviderRegistry(logger);
  const manager = new AgentManager({
    logger,
    registry: storage,
    timeline,
    clients: createTestAgentClients({
      ...options,
      onStartTurn: (prompt, config) =>
        prompts.push({ provider: config.provider, text: renderProviderPromptText(prompt) }),
    }),
    providerDefinitions: {
      claude: definitions.claude,
      codex: definitions.codex,
      opencode: definitions.opencode,
    },
  });
  onTestFinished(async () => {
    await manager.flush().catch(() => undefined);
    await timeline.close().catch(() => undefined);
  });

  const deps = { agentManager: manager, agentStorage: storage, logger };

  /** Send as the agent queue does, and wait for the turn to end. */
  async function send(agentId: string, prompt: AgentPromptInput) {
    const dispatch = await sendPreparedPromptToAgent({
      ...deps,
      agentId,
      prompt,
      runOptions: { clientMessageId: randomUUID() },
    });
    if (dispatch.disposition === "turn_started") await dispatch.started;
    const result = await manager.waitForAgentEvent(agentId);
    await manager.flush();
    return result;
  }

  async function setDeferred(agentIds: string[], target: DeferredProviderSwitchTarget | null) {
    return buildSetDeferredSwitchResponse(
      {
        agentManager: manager,
        resolveAgentId: async (identifier) =>
          (await storage.get(identifier))
            ? { ok: true, agentId: identifier }
            : { ok: false, error: `Agent not found: ${identifier}` },
        logger,
        now: () => new Date("2026-12-22T00:00:00.000Z"),
      },
      { type: "agent.provider.set_deferred_switch.request", requestId: "req-1", agentIds, target },
    );
  }

  async function deferredOf(agentId: string) {
    const metadata = manager.getAgent(agentId)?.metadata ?? (await storage.get(agentId))?.metadata;
    return readDeferredProviderSwitch(metadata);
  }

  /** A claude agent that has answered once and is then closed. */
  async function createClosedAgent() {
    const agent = await manager.createAgent({ provider: "claude", cwd: dir }, randomUUID(), {
      metadata: { ticket: "T-1" },
    });
    await send(agent.id, "Hello");
    await manager.closeAgent(agent.id);
    return agent.id;
  }

  return {
    ...deps,
    dir,
    timeline,
    storage,
    manager,
    prompts,
    send,
    setDeferred,
    deferredOf,
    createClosedAgent,
  };
}

describe("deferred provider switch", () => {
  it("switches a closed agent on its next message, keeping its id and history", async () => {
    const h = createHarness();
    const agentId = await h.createClosedAgent();

    const response = await h.setDeferred([agentId], TO_CODEX);
    expect(response).toEqual({
      requestId: "req-1",
      results: [
        {
          agentId,
          deferredSwitch: { ...TO_CODEX, requestedAt: "2026-12-22T00:00:00.000Z" },
          error: null,
        },
      ],
      error: null,
    });
    // Setting the switch loads nothing.
    expect(h.manager.getAgent(agentId)).toBeNull();

    const result = await h.send(agentId, "respond with exactly: second");

    expect(result.status).toBe("idle");
    const agent = h.manager.getAgent(agentId)!;
    expect(agent.provider).toBe("codex");
    expect(agent.config.model).toBe("gpt-5.4");
    expect(agent.config.thinkingOptionId).toBe("high");
    expect(agent.currentModeId).toBe("bypassPermissions");
    expect(agent.metadata).toEqual({ ticket: "T-1" });
    expect((await h.storage.get(agentId))?.metadata).toEqual({ ticket: "T-1" });

    expect(h.prompts.map((prompt) => prompt.provider)).toEqual(["claude", "codex"]);
    expect(h.prompts[1]!.text).toContain("<chat-history-summary>");
    expect(h.prompts[1]!.text).toContain("respond with exactly: second");
    const texts = (await h.timeline.readRows({ agentId })).flatMap((row) =>
      row.item.type === "user_message" ? [row.item.text] : [],
    );
    expect(texts).toEqual(["Hello", "respond with exactly: second"]);
  });

  it("leaves the switch for a later message after a command or a structured run", async () => {
    const h = createHarness();
    const agentId = await h.createClosedAgent();
    await h.setDeferred([agentId], TO_CODEX);

    expect(await dispatchDeferredProviderSwitch({ ...h, agentId, prompt: "/compact" })).toBeNull();
    expect(
      await dispatchDeferredProviderSwitch({
        ...h,
        agentId,
        prompt: "Summarize",
        runOptions: { outputSchema: { type: "object" } },
      }),
    ).toBeNull();

    expect(await h.deferredOf(agentId)).toMatchObject({ provider: "codex" });
    expect(h.prompts.map((prompt) => prompt.provider)).toEqual(["claude"]);
  });

  it("delivers to the current provider and marks the switch failed when the target can't open", async () => {
    let codexOpens = 0;
    const h = createHarness({
      beforeCreateSession: async (config) => {
        if (config.provider !== "codex") return;
        codexOpens += 1;
        throw new Error("codex CLI failed to start");
      },
    });
    const agentId = await h.createClosedAgent();
    await h.setDeferred([agentId], TO_CODEX);

    expect((await h.send(agentId, "respond with exactly: kept")).lastMessage).toBe("kept");
    expect(h.manager.getAgent(agentId)?.provider).toBe("claude");
    expect(await h.deferredOf(agentId)).toMatchObject({
      provider: "codex",
      failure: { message: "codex CLI failed to start" },
    });

    // A failed switch is not retried until it is set again.
    await h.send(agentId, "respond with exactly: still kept");
    expect(codexOpens).toBe(1);
    expect(h.prompts.map((prompt) => prompt.provider)).toEqual(["claude", "claude", "claude"]);
  });

  it("applies the settings and clears the switch when the agent is on the provider already", async () => {
    const h = createHarness();
    const agentId = await h.createClosedAgent();
    await h.setDeferred([agentId], {
      provider: "claude",
      model: "sonnet",
      thinkingOptionId: "high",
    });

    expect((await h.send(agentId, "respond with exactly: same")).lastMessage).toBe("same");
    const agent = h.manager.getAgent(agentId)!;
    expect(agent.provider).toBe("claude");
    expect(agent.config.model).toBe("sonnet");
    expect(agent.config.thinkingOptionId).toBe("high");
    expect(await h.deferredOf(agentId)).toBeNull();
  });

  it("ends with a switch the user makes", async () => {
    const h = createHarness();
    const agentId = await h.createClosedAgent();
    await h.setDeferred([agentId], TO_CODEX);

    const switched = await startProviderSwitchTurn({
      ...h,
      agentId,
      providerSwitch: { provider: "codex", model: "gpt-5.4-mini" },
      prompt: "respond with exactly: chosen",
      messageId: randomUUID(),
    });
    if (switched.disposition === "turn_started") await switched.started;
    await h.manager.waitForAgentEvent(agentId);

    expect(h.manager.getAgent(agentId)?.config.model).toBe("gpt-5.4-mini");
    expect(await h.deferredOf(agentId)).toBeNull();
  });

  it("ends with a queued switch to the provider the agent is on", async () => {
    const h = createHarness();
    const agentId = await h.createClosedAgent();
    await h.setDeferred([agentId], TO_CODEX);

    const dispatch = await runQueuedProviderSwitch({
      ...h,
      agentId,
      providerSwitch: { provider: "claude" },
      prompt: "respond with exactly: stay",
      messageId: randomUUID(),
      idleOnly: false,
      admit: () => true,
    });
    if (dispatch.disposition === "turn_started") await dispatch.started;

    expect((await h.manager.waitForAgentEvent(agentId)).lastMessage).toBe("stay");
    expect(h.manager.getAgent(agentId)?.provider).toBe("claude");
    expect(await h.deferredOf(agentId)).toBeNull();
  });

  it("switches an agent when its schedule fires", async () => {
    const h = createHarness();
    const agentId = await h.createClosedAgent();
    await h.setDeferred([agentId], TO_CODEX);
    const unused = async () => {
      throw new Error("Schedule targets an agent");
    };
    const service = new ScheduleService({
      paseoHome: h.dir,
      logger: h.logger,
      agentManager: h.manager,
      agentStorage: h.storage,
      createAgent: unused,
      createDirectoryWorkspace: unused,
      createPaseoWorktreeWorkspace: unused,
      archiveWorkspace: unused,
      startDeferredProviderSwitch: async (id, prompt) =>
        (await dispatchDeferredProviderSwitch({ ...h, agentId: id, prompt })) !== null,
    });
    const now = new Date().toISOString();
    const schedule: StoredSchedule = {
      id: "schedule-1",
      name: null,
      prompt: "Check the build",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "agent", agentId },
      status: "active",
      createdAt: now,
      updatedAt: now,
      nextRunAt: now,
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    };

    const result = await (
      service as unknown as {
        executeSchedule(schedule: StoredSchedule, runId: string): Promise<{ agentId: string }>;
      }
    ).executeSchedule(schedule, "run-1");

    expect(result.agentId).toBe(agentId);
    expect(h.manager.getAgent(agentId)?.provider).toBe("codex");
    expect(h.prompts.map((prompt) => prompt.provider)).toEqual(["claude", "codex"]);
    expect(h.prompts[1]!.text).toContain("Check the build");
    expect(await h.deferredOf(agentId)).toBeNull();
  });

  it("sets and clears switches in bulk, reporting each agent", async () => {
    const h = createHarness();
    const first = await h.createClosedAgent();
    const second = await h.createClosedAgent();

    const set = await h.setDeferred([first, "missing", second], TO_CODEX);
    expect(set.results.map((result) => [result.agentId, result.error])).toEqual([
      [first, null],
      ["missing", "Agent not found: missing"],
      [second, null],
    ]);
    expect(await h.deferredOf(second)).toMatchObject({ provider: "codex" });

    const cleared = await h.setDeferred([first, second], null);
    expect(cleared.results.map((result) => result.deferredSwitch)).toEqual([null, null]);
    expect((await h.storage.get(first))?.metadata).not.toHaveProperty(DEFERRED_PROVIDER_SWITCH_KEY);

    expect(await h.setDeferred([first], { provider: "nope" })).toEqual({
      requestId: "req-1",
      results: [],
      error: "Unknown provider: nope",
    });
  });

  describe("keeps a change made while a switch is under way", () => {
    const NEWER = { ...TO_CODEX, model: "gpt-5.4-mini" };

    /** A closed agent with a switch to Codex, and `change` made while Codex opens. */
    async function changeWhileCodexOpens(
      change: DeferredProviderSwitchTarget | null,
      opens: boolean,
    ) {
      let changed: Promise<unknown> | undefined;
      const h = createHarness({
        beforeCreateSession: async (config) => {
          if (config.provider !== "codex") return;
          changed ??= h.setDeferred([agentId], change);
          if (!opens) throw new Error("codex CLI failed to start");
        },
      });
      const agentId = await h.createClosedAgent();
      await h.setDeferred([agentId], TO_CODEX);
      return { h, agentId, changed: () => changed };
    }

    it("a switch set while the agent moves", async () => {
      const { h, agentId, changed } = await changeWhileCodexOpens(NEWER, true);

      await h.send(agentId, "respond with exactly: moved");

      await changed();
      expect(h.manager.getAgent(agentId)?.provider).toBe("codex");
      expect(await h.deferredOf(agentId)).toEqual({ ...NEWER, requestedAt: expect.any(String) });
    });

    it("a switch set while the target fails to open", async () => {
      const { h, agentId, changed } = await changeWhileCodexOpens(NEWER, false);

      await h.send(agentId, "respond with exactly: kept");

      await changed();
      expect(h.manager.getAgent(agentId)?.provider).toBe("claude");
      expect(await h.deferredOf(agentId)).toEqual({ ...NEWER, requestedAt: expect.any(String) });
    });

    it("a clear made while the target fails to open", async () => {
      const { h, agentId, changed } = await changeWhileCodexOpens(null, false);

      await h.send(agentId, "respond with exactly: kept");

      await changed();
      expect(await h.deferredOf(agentId)).toBeNull();
    });

    it("a switch set while the settings apply on the current provider", async () => {
      let changed: Promise<unknown> | undefined;
      const h = createHarness({
        beforeSetMode: async () => {
          changed ??= h.setDeferred([agentId], TO_CODEX);
        },
      });
      const agentId = await h.createClosedAgent();
      await h.setDeferred([agentId], { provider: "claude", modeId: "bypassPermissions" });

      await h.send(agentId, "respond with exactly: same");

      await changed;
      expect(h.manager.getAgent(agentId)?.currentModeId).toBe("bypassPermissions");
      expect(await h.deferredOf(agentId)).toMatchObject({ provider: "codex" });
    });

    it("a switch set while a switch the user makes opens", async () => {
      const { h, agentId, changed } = await changeWhileCodexOpens(NEWER, true);

      const switched = await startProviderSwitchTurn({
        ...h,
        agentId,
        providerSwitch: { provider: "codex" },
        prompt: "respond with exactly: chosen",
        messageId: randomUUID(),
      });
      if (switched.disposition === "turn_started") await switched.started;
      await h.manager.waitForAgentEvent(agentId);

      await changed();
      expect(await h.deferredOf(agentId)).toEqual({ ...NEWER, requestedAt: expect.any(String) });
    });
  });
});
