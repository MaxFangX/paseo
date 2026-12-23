// PATCH(deferred-provider-switch): fork-only module.
import type { DeferredProviderSwitchTarget } from "@getpaseo/protocol/deferred-provider-switch";
import { afterEach, expect, it } from "vitest";
import {
  listDeferredSwitches,
  setDeferredSwitches,
  type DeferredSwitchClient,
} from "./deferred-switch.js";

const SOL = {
  id: "codex-sol-worker",
  name: "Sol 6.2 xhigh",
  provider: "codex",
  model: "gpt-6.2-sol",
  modeId: "full-access",
  thinkingOptionId: "xhigh",
};

afterEach(() => {
  process.exitCode = undefined;
});

/** A host that sets every switch but one on an agent named "missing". */
function fakeHost(
  options: { features?: Record<string, boolean>; agents?: Array<Record<string, unknown>> } = {},
) {
  const sent: Array<{ agentIds: string[]; target: DeferredProviderSwitchTarget | null }> = [];
  const client = {
    getLastServerInfoMessage: () => ({
      features: options.features ?? { agentDeferredProviderSwitch: true },
    }),
    getDaemonConfig: async () => ({ requestId: "r", config: { agentProfiles: [SOL] } }),
    setDeferredProviderSwitch: async (
      agentIds: string[],
      target: DeferredProviderSwitchTarget | null,
    ) => {
      sent.push({ agentIds, target });
      return {
        requestId: "r",
        error: null,
        results: agentIds.map((agentId) =>
          agentId === "missing"
            ? { agentId, deferredSwitch: null, error: "Agent not found: missing" }
            : { agentId, deferredSwitch: target && { ...target, requestedAt: "now" }, error: null },
        ),
      };
    },
    fetchAgents: async () => ({
      entries: (options.agents ?? []).map((agent) => ({ agent })),
      pageInfo: { nextCursor: null },
    }),
    close: async () => {},
  };
  const connect = async () => client as unknown as DeferredSwitchClient;
  return { connect, sent };
}

it("sets a profile's settings on every agent, with a flag overriding its own", async () => {
  const { connect, sent } = fakeHost();

  const result = await setDeferredSwitches(
    ["a1", "a2"],
    { profile: "Sol 6.2 xhigh", thinking: "high" },
    connect,
  );

  expect(sent).toEqual([
    {
      agentIds: ["a1", "a2"],
      target: {
        provider: "codex",
        model: "gpt-6.2-sol",
        modeId: "full-access",
        thinkingOptionId: "high",
      },
    },
  ]);
  expect(result.data.map((row) => [row.agentId, row.model, row.thinking])).toEqual([
    ["a1", "gpt-6.2-sol", "high"],
    ["a2", "gpt-6.2-sol", "high"],
  ]);
  expect(process.exitCode).toBeUndefined();
});

it("reports each agent and fails the command when one wasn't set", async () => {
  const { connect } = fakeHost();

  const result = await setDeferredSwitches(
    ["a1", "missing"],
    { provider: "codex/gpt-6.3-astra" },
    connect,
  );

  expect(result.data.map((row) => [row.agentId, row.model, row.error])).toEqual([
    ["a1", "gpt-6.3-astra", null],
    ["missing", null, "Agent not found: missing"],
  ]);
  expect(process.exitCode).toBe(1);
});

it("refuses a profile with a provider, an unknown profile, and an old host", async () => {
  const { connect, sent } = fakeHost();
  await expect(
    setDeferredSwitches(["a1"], { profile: "Sol 6.2 xhigh", provider: "claude" }, connect),
  ).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
  await expect(setDeferredSwitches(["a1"], { profile: "Nope" }, connect)).rejects.toMatchObject({
    code: "PROFILE_NOT_FOUND",
  });
  expect(sent).toEqual([]);

  const old = fakeHost({ features: {} });
  await expect(
    setDeferredSwitches(["a1"], { provider: "codex" }, old.connect),
  ).rejects.toMatchObject({ code: "DAEMON_UPDATE_REQUIRED" });
});

it("lists only the agents that have a switch, with the failure of one that failed", async () => {
  const deferred = { provider: "codex", model: "gpt-6.2-sol", requestedAt: "then" };
  const { connect } = fakeHost({
    agents: [
      { id: "a1", title: "Waiting", metadata: { "paseo.deferredProviderSwitch": deferred } },
      { id: "a2", title: "Plain", metadata: {} },
      {
        id: "a3",
        title: "Failed",
        metadata: {
          "paseo.deferredProviderSwitch": { ...deferred, failure: { message: "no CLI", at: "t" } },
        },
      },
    ],
  });

  const result = await listDeferredSwitches({}, connect);

  expect(result.data.map((row) => [row.agentId, row.title, row.model, row.error])).toEqual([
    ["a1", "Waiting", "gpt-6.2-sol", null],
    ["a3", "Failed", "gpt-6.2-sol", "no CLI"],
  ]);
});
