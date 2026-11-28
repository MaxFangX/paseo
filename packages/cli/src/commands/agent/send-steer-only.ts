// PATCH(steer-only): fork-only module.
//
// `paseo send --behavior steer-only`: the message joins the agent's running turn, or the command
// fails with a line starting "not steered:" and the agent is left untouched. It is for
// unattended senders, which must never interrupt a turn or answer a permission prompt. Any other
// failure means the daemon could not say whether the message was delivered.
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { CommandError } from "../../output/index.js";

type SteerOnlyClient = Pick<DaemonClient, "steerAgentOnly">;

/** Steers, and returns the empty receipt of a send that was not queued. */
export async function sendSteerOnly(
  client: SteerOnlyClient,
  agentId: string,
  prompt: string,
  options: Parameters<SteerOnlyClient["steerAgentOnly"]>[2],
): Promise<{ deliveryStatus?: "queued"; notice?: string }> {
  const outcome = await client.steerAgentOnly(agentId, prompt, options);
  if (!outcome.steered) {
    const error: CommandError = {
      code: "NOT_STEERED",
      message: `not steered: ${outcome.reason}`,
    };
    throw error;
  }
  return {};
}
