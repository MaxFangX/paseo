// PATCH(bypass-auto-deny): fork-only test.
import type { CanUseTool, PermissionMode, Query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";
import {
  type BypassAutoDenyPluginHost,
  bypassApprovesAsk,
  followBypassAutoDeny,
} from "./bypass-auto-deny-gate.js";

const PLUGIN_ID = "bypass-auto-deny";
// Claude Code sends these fields, but this SDK version does not declare them on CanUseTool.
const OWN_CHECK = {
  signal: new AbortController().signal,
  toolUseID: "rm",
  decisionReason: "Dangerous rm command",
  decisionReasonType: "safetyCheck",
};

function pluginHost(initial: { running: boolean; settings: unknown }) {
  let state = initial;
  const statusListeners = new Set<(pluginId: string) => void>();
  const settingsListeners = new Set<(pluginId: string, settingsId: string) => void>();
  const host: BypassAutoDenyPluginHost = {
    catalog: () => (state.running ? [{ id: PLUGIN_ID }] : []),
    subscribe(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    subscribeSettings(listener) {
      settingsListeners.add(listener);
      return () => settingsListeners.delete(listener);
    },
    invokePluginRpc: async () => state.settings,
  };
  return {
    host,
    saveSettings(enabled: boolean) {
      state = { ...state, settings: { status: "ready", revision: "r2", values: { enabled } } };
      for (const listener of settingsListeners) listener(PLUGIN_ID, PLUGIN_ID);
    },
    stop() {
      state = { ...state, running: false };
      for (const listener of statusListeners) listener(PLUGIN_ID);
    },
  };
}

const ready = (enabled: boolean) => ({ status: "ready", revision: "r1", values: { enabled } });

let stopFollowing: (() => void) | null = null;
afterEach(() => {
  stopFollowing?.();
  stopFollowing = null;
});

function follow(host: BypassAutoDenyPluginHost): void {
  stopFollowing = followBypassAutoDeny(host);
}

async function expectApproves(expected: boolean): Promise<void> {
  await vi.waitFor(() => expect(bypassApprovesAsk("Bash", OWN_CHECK)).toBe(expected));
}

describe("bypass auto-deny gate", () => {
  test("leaves Claude's own checks to the plugin while it runs with its setting on", async () => {
    const plugin = pluginHost({ running: true, settings: ready(true) });
    follow(plugin.host);
    await expectApproves(false);

    plugin.saveSettings(false);
    await expectApproves(true);

    plugin.saveSettings(true);
    await expectApproves(false);

    plugin.stop();
    await expectApproves(true);
  });

  test("takes unreadable settings for the plugin's defaults, which are on", async () => {
    follow(
      pluginHost({ running: true, settings: { status: "invalid", revision: "r1", error: "x" } })
        .host,
    );
    await expectApproves(false);
  });

  test("approves as upstream does when the plugin is not running", async () => {
    follow(pluginHost({ running: false, settings: ready(true) }).host);
    await expectApproves(true);
    expect(bypassApprovesAsk("Bash", { ...OWN_CHECK, decisionReasonType: "rule" })).toBe(false);
  });
});

describe("Claude in Bypass", () => {
  async function bypassSession() {
    let requestPermission: CanUseTool | undefined;
    const query = Object.assign((async function* () {})(), {
      async setPermissionMode(_mode: PermissionMode) {},
      close() {},
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude",
      queryFactory: ({ options }) => {
        requestPermission = options.canUseTool;
        return query as Query;
      },
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      modeId: "bypassPermissions",
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    // PATCH(lazy-model-switch): re-applying the launch mode no longer launches a process.
    await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();
    if (!requestPermission) throw new Error("SDK permission callback was not installed");
    return { session, events, requestPermission };
  }

  test("asks, for the plugin to deny, while the plugin is on", async () => {
    follow(pluginHost({ running: true, settings: ready(true) }).host);
    await expectApproves(false);
    const { session, events, requestPermission } = await bypassSession();
    try {
      const resolution = requestPermission("Bash", { command: "rm -rf build" }, OWN_CHECK);
      const requested = events.find((event) => event.type === "permission_requested");
      if (requested?.type !== "permission_requested") throw new Error("No permission request");
      await session.respondToPermission(requested.request.id, { behavior: "deny" });
      await expect(resolution).resolves.toMatchObject({ behavior: "deny" });
    } finally {
      await session.close();
    }
  });

  test("approves Claude's own check without asking while the plugin is off", async () => {
    follow(pluginHost({ running: true, settings: ready(false) }).host);
    await expectApproves(true);
    const { session, events, requestPermission } = await bypassSession();
    try {
      const input = { command: "rm -rf build" };
      await expect(requestPermission("Bash", input, OWN_CHECK)).resolves.toMatchObject({
        behavior: "allow",
        updatedInput: input,
      });
      expect(events.filter((event) => event.type.startsWith("permission_"))).toEqual([]);
    } finally {
      await session.close();
    }
  });
});
