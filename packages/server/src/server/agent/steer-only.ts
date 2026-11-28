// PATCH(steer-only): fork-only module.
//
// A send that joins the agent's running turn or does nothing. Every other send that steers
// falls back to replacing the turn when the provider refuses the steer (a slash command to
// Claude, a Codex turn that is not steerable, a provider that cannot steer), and denies a waiting
// permission prompt. An unattended sender such as a notifier must do neither, and cannot see
// those states from outside to steer around them.
//
// So this send never loads, unarchives or wakes an agent, and reports why it left one alone.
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
    // Claude gives a steer a timeline row only when it carries a message id.
    const { prompt, messageId } = prepareAgentMessage(
      buildAgentPrompt(msg.text, msg.images),
      source,
      msg.messageId ?? randomUUID(),
    );
    const result = await deps.agentManager.steerOnly(agentId, prompt, {
      clientMessageId: messageId,
    });
    deps.logger.info({ agentId, ...result }, "agent.steer_only");
    const reason = result.steered ? null : result.reason;
    return { requestId, agentId, steered: result.steered, reason, error: null };
  } catch (error) {
    deps.logger.error({ err: error, agentId }, "Failed to handle agent.steer_only.request");
    const message = error instanceof Error ? error.message : String(error);
    return { requestId, agentId, steered: false, reason: null, error: message };
  }
}
