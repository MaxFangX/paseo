// PATCH(deferred-provider-switch): fork-only module.
import { describe, expect, it } from "vitest";

import {
  DEFERRED_PROVIDER_SWITCH_KEY,
  readDeferredProviderSwitch,
} from "./deferred-provider-switch.js";
import {
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";

describe("deferred provider switch messages", () => {
  it("accepts a request that sets a switch on several agents", () => {
    const request = SessionInboundMessageSchema.parse({
      type: "agent.provider.set_deferred_switch.request",
      requestId: "defer-1",
      agentIds: ["agent-1", "agent-2"],
      target: { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "xhigh" },
    });

    expect(request).toMatchObject({
      agentIds: ["agent-1", "agent-2"],
      target: { provider: "codex", model: "gpt-6.3-astra" },
    });
  });

  it("accepts a null target, which clears the switch", () => {
    const request = SessionInboundMessageSchema.parse({
      type: "agent.provider.set_deferred_switch.request",
      requestId: "defer-2",
      agentIds: ["agent-1"],
      target: null,
    });

    expect(request).toMatchObject({ target: null });
  });

  it("carries a result per agent", () => {
    const payload = {
      requestId: "defer-1",
      results: [
        {
          agentId: "agent-1",
          deferredSwitch: { provider: "codex", requestedAt: "2026-12-22T00:00:00.000Z" },
          error: null,
        },
        { agentId: "agent-2", deferredSwitch: null, error: "Agent not found: agent-2" },
      ],
      error: null,
    };
    const response = SessionOutboundMessageSchema.parse({
      type: "agent.provider.set_deferred_switch.response",
      payload,
    });

    expect(response).toEqual({ type: "agent.provider.set_deferred_switch.response", payload });
  });

  it("advertises the request as an optional host feature", () => {
    const parsed = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv-test",
      features: { agentDeferredProviderSwitch: true },
    });

    expect(parsed.features?.agentDeferredProviderSwitch).toBe(true);
  });
});

describe("readDeferredProviderSwitch", () => {
  it("reads the switch from agent metadata", () => {
    const metadata = {
      other: 1,
      [DEFERRED_PROVIDER_SWITCH_KEY]: {
        provider: "codex",
        model: "gpt-6.2-sol",
        requestedAt: "2026-12-22T00:00:00.000Z",
        failure: { message: "codex is unavailable", at: "2026-12-22T01:00:00.000Z" },
      },
    };

    expect(readDeferredProviderSwitch(metadata)).toEqual(metadata[DEFERRED_PROVIDER_SWITCH_KEY]);
  });

  it("reads none from missing or malformed metadata", () => {
    expect(readDeferredProviderSwitch(undefined)).toBeNull();
    expect(readDeferredProviderSwitch({})).toBeNull();
    expect(readDeferredProviderSwitch({ [DEFERRED_PROVIDER_SWITCH_KEY]: "codex" })).toBeNull();
  });
});
