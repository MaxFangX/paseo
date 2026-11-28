// PATCH(steer-only): fork-only module.
import { expect, it } from "vitest";
import { sendWithoutInterrupting } from "./send-steer-only.js";

/** A client that answers with `outcome` and records the options of each send. */
function clientAnswering(
  outcome: { delivery: "steered" } | { delivery: null; reason: string; hostUnsupported?: true },
) {
  const sent: unknown[] = [];
  const client = {
    sendWithoutInterrupting: async (_agentId: string, _text: string, options?: unknown) => {
      sent.push(options);
      return outcome;
    },
  };
  return { client, sent };
}

it("returns an empty receipt once the message is delivered", async () => {
  const { client, sent } = clientAnswering({ delivery: "steered" });

  await expect(
    sendWithoutInterrupting(client, "agent-1", "hello", { sourceAgentId: "sender-1" }),
  ).resolves.toEqual({});
  expect(sent).toEqual([{ sourceAgentId: "sender-1" }]);
});

it("fails with a line the caller can recognize when the agent was left alone", async () => {
  const { client } = clientAnswering({ delivery: null, reason: "no turn is running" });

  await expect(sendWithoutInterrupting(client, "agent-1", "hello", {})).rejects.toEqual({
    code: "NOT_STEERED",
    message: "not steered: no turn is running",
  });
});

it("fails under a code of its own when the host is too old to be asked", async () => {
  const reason = "the Paseo host does not support steer-only yet";
  const { client } = clientAnswering({ delivery: null, reason, hostUnsupported: true });

  await expect(sendWithoutInterrupting(client, "agent-1", "hello", {})).rejects.toEqual({
    code: "HOST_UNSUPPORTED",
    message: `not steered: ${reason}`,
  });
});
