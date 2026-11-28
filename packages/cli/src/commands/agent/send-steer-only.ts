// PATCH(steer-only): fork-only module.
//
// `paseo send --behavior steer-only`: a send for unattended senders, which must never interrupt
// a turn or answer a permission prompt. The message joins the agent's running turn. Otherwise
// the command fails with a line starting "not steered:" and the agent is left untouched: under
// the code NOT_STEERED when the daemon decided so, and HOST_UNSUPPORTED when the daemon is too
// old to be asked, so that a caller can fall back to another send. Any other failure means the
// daemon could not say whether the message was delivered.
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { CommandError } from "../../output/index.js";

export const GENTLE_BEHAVIORS = ["steer-only"] as const;
export type GentleBehavior = (typeof GENTLE_BEHAVIORS)[number];

export function isGentleBehavior(behavior: string | undefined): behavior is GentleBehavior {
  return GENTLE_BEHAVIORS.some((gentle) => gentle === behavior);
}

type GentleClient = Pick<DaemonClient, "sendWithoutInterrupting">;

/** Delivers the message, and returns the empty receipt of a send that was not queued. */
export async function sendWithoutInterrupting(
  client: GentleClient,
  agentId: string,
  prompt: string,
  options: Pick<
    NonNullable<Parameters<GentleClient["sendWithoutInterrupting"]>[2]>,
    "images" | "sourceAgentId"
  >,
): Promise<{ deliveryStatus?: "queued"; notice?: string }> {
  const outcome = await client.sendWithoutInterrupting(agentId, prompt, options);
  if (!outcome.delivery) {
    const error: CommandError = {
      code: outcome.hostUnsupported ? "HOST_UNSUPPORTED" : "NOT_STEERED",
      message: `not steered: ${outcome.reason}`,
    };
    throw error;
  }
  return {};
}
