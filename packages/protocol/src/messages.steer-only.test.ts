// PATCH(steer-only): fork-only module.
import { expect, it } from "vitest";

import {
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";

it("accepts a steer-only request from a person or from an agent", () => {
  const request = { type: "agent.steer_only.request", requestId: "steer-1", agentId: "agent-1" };
  const fromPerson = { ...request, text: "hello" };
  const fromAgent = {
    ...fromPerson,
    sourceAgentId: "sender-1",
    messageId: "message-1",
    startWhenIdle: true,
  };

  expect(SessionInboundMessageSchema.parse(fromPerson)).toEqual(fromPerson);
  expect(SessionInboundMessageSchema.parse(fromAgent)).toEqual(fromAgent);
});

it("carries an agent left alone as a reason, with no error", () => {
  const response = {
    type: "agent.steer_only.response",
    payload: {
      requestId: "steer-1",
      agentId: "agent-1",
      delivery: null,
      reason: "no turn is running",
      error: null,
    },
  };

  expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
});

it("advertises steer-only as an optional host feature", () => {
  const parsed = ServerInfoStatusPayloadSchema.parse({
    status: "server_info",
    serverId: "srv-test",
    features: { agentSteerOnly: true },
  });

  expect(parsed.features).toMatchObject({ agentSteerOnly: true });
});
