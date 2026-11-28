// PATCH(steer-only): fork-only module.
import { expect, it } from "vitest";
import { sendSteerOnly } from "./send-steer-only.js";

it("returns an empty receipt once the message has joined the turn", async () => {
  const client = { steerAgentOnly: async () => ({ steered: true as const }) };

  await expect(sendSteerOnly(client, "agent-1", "hello", {})).resolves.toEqual({});
});

it("fails with a line the caller can recognize when the agent was left alone", async () => {
  const client = {
    steerAgentOnly: async () => ({ steered: false as const, reason: "no turn is running" }),
  };

  await expect(sendSteerOnly(client, "agent-1", "hello", {})).rejects.toEqual({
    code: "NOT_STEERED",
    message: "not steered: no turn is running",
  });
});
