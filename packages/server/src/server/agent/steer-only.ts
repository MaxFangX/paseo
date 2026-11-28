// PATCH(steer-only): fork-only module.
//
// A send that joins the agent's running turn or does nothing. Every other send that steers
// falls back to replacing the turn or to waiting in the agent's queue when the provider refuses
// the steer (a slash command to Claude, a Codex turn that is not steerable, a provider that
// cannot steer), and denies a waiting permission prompt. An unattended sender such as a notifier
// must do none of that, and cannot see those states from outside to steer around them.
//
// So this send never loads, unarchives or wakes an agent, and reports why it left one alone. A
// command the provider handles outside a turn, such as Codex's `/compact`, never joins a running
// one.
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type {
  AgentSteerOnlyRequestMessage,
  AgentSteerOnlyResponseMessage,
} from "@getpaseo/protocol/messages";

import { prepareAgentMessage } from "./agent-messages/index.js";
import type { AgentManager } from "./agent-manager.js";
import { resolvePromptSource } from "./agent-prompt.js";
import type { AgentStorage } from "./agent-storage.js";
import { buildAgentPrompt } from "./prompt-attachments.js";

export interface SteerOnlyDeps {
  agentManager: Pick<AgentManager, "getAgent" | "steerOnly">;
  agentStorage: AgentStorage;
  logger: Logger;
}

/** Answers a steer-only request whose `agentId` is already resolved. */
export async function buildAgentSteerOnlyResponse(
  deps: SteerOnlyDeps,
  msg: AgentSteerOnlyRequestMessage,
): Promise<AgentSteerOnlyResponseMessage["payload"]> {
  const { requestId, agentId } = msg;
  try {
    const source = await resolvePromptSource(
      msg.sourceAgentId ? { kind: "agent-message", agentId: msg.sourceAgentId } : undefined,
      deps.agentManager,
      deps.agentStorage,
    );
    // A steer gets a timeline row only when it carries a message id.
    const { prompt, messageId } = prepareAgentMessage(
      buildAgentPrompt(msg.text, msg.images),
      source,
      msg.messageId ?? randomUUID(),
    );
    const result = await deps.agentManager.steerOnly(agentId, prompt, {
      clientMessageId: messageId,
    });
    deps.logger.info({ agentId, ...result }, "agent.steer_only");
    return result.steered
      ? { requestId, agentId, delivery: "steered", reason: null, error: null }
      : { requestId, agentId, delivery: null, reason: result.reason, error: null };
  } catch (error) {
    deps.logger.error({ err: error, agentId }, "Failed to handle agent.steer_only.request");
    const message = error instanceof Error ? error.message : String(error);
    return { requestId, agentId, delivery: null, reason: null, error: message };
  }
}
