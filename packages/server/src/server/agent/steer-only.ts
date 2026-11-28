// PATCH(steer-only): fork-only module.
//
// A send that joins the agent's running turn or does nothing. Every other send that steers
// falls back to replacing the turn or to waiting in the agent's queue when the provider refuses
// the steer (a slash command to Claude, a Codex turn that is not steerable, a provider that
// cannot steer), and denies a waiting permission prompt. An unattended sender such as a notifier
// must do none of that, and cannot see those states from outside to steer around them.
//
// By default it never loads, unarchives or wakes an agent, and reports why it left one alone.
// Asked to `startWhenIdle`, it loads the agent and starts a turn on it when nothing is under way
// and nothing waits in its queue. An archived agent stays archived either way.
//
// A command the provider handles outside a turn, such as Codex's `/compact`, never joins a
// running one. Asked to `startWhenIdle`, an idle agent runs it as a plain send would.
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type {
  AgentSteerOnlyRequestMessage,
  AgentSteerOnlyResponseMessage,
} from "@getpaseo/protocol/messages";

import { ensureAgentLoaded } from "./agent-loading.js";
import {
  prepareAgentMessage,
  type AgentMessageDelivery,
  type AgentPromptSource,
} from "./agent-messages/index.js";
import { NO_TURN_RUNNING, type AgentManager } from "./agent-manager.js";
import {
  AgentTurnBusyError,
  resolvePromptSource,
  sendPromptToAgent,
  waitForAgentRunStartWithTimeout,
} from "./agent-prompt.js";
import type { AgentPromptInput } from "./agent-sdk-types.js";
import type { AgentStorage } from "./agent-storage.js";
import { buildAgentPrompt } from "./prompt-attachments.js";

export interface SteerOnlyDeps {
  agentManager: AgentManager;
  agentMessages: Pick<AgentMessageDelivery, "sendDirect" | "list">;
  agentStorage: AgentStorage;
  logger: Logger;
}

/** The message as sent, before it is put in a provider prompt. */
interface Message {
  agentId: string;
  prompt: AgentPromptInput;
  source: AgentPromptSource | undefined;
  messageId: string;
}

type Delivery =
  | { delivery: "steered" | "started" | "out_of_band" }
  | { delivery: null; reason: string };

function leftAlone(reason: string): Delivery {
  return { delivery: null, reason };
}

/** A start refused because messages wait in the agent's queue. */
class QueueWaitingError extends Error {}

async function deliver(
  deps: SteerOnlyDeps,
  message: Message,
  startWhenIdle: boolean,
): Promise<Delivery> {
  const { agentId } = message;
  if (startWhenIdle) {
    if ((await deps.agentStorage.get(agentId))?.archivedAt) {
      return leftAlone("the agent is archived");
    }
    await ensureAgentLoaded(agentId, deps);
  }

  // A steer gets a timeline row only when it carries a message id.
  const { prompt, messageId } = prepareAgentMessage(
    message.prompt,
    message.source,
    message.messageId,
  );
  const steer = await deps.agentManager.steerOnly(agentId, prompt, { clientMessageId: messageId });
  if (steer.steered) {
    return { delivery: "steered" };
  }
  if (!startWhenIdle || steer.reason !== NO_TURN_RUNNING) {
    return leftAlone(steer.reason);
  }
  return await startIdle(deps, message);
}

/**
 * Starts a turn through the agent's message delivery, in the lane its queue dispatches in, and
 * only while that queue is empty: the message never runs ahead of one waiting there, whether a
 * Stop holds it or not.
 */
async function startIdle(deps: SteerOnlyDeps, message: Message): Promise<Delivery> {
  const { agentId } = message;
  try {
    const result = await sendPromptToAgent({
      ...message,
      agentMessages: deps.agentMessages,
      agentManager: deps.agentManager,
      agentStorage: deps.agentStorage,
      logger: deps.logger,
      idleOnly: true,
      unarchive: false,
      beforeDispatch: async () => {
        if ((await deps.agentMessages.list(agentId)).items.length > 0) {
          throw new QueueWaitingError();
        }
      },
    });
    if (result.disposition === "queued") {
      throw new Error(`Message ${message.messageId} was queued instead of started`);
    }
    if (result.disposition === "turn_started") {
      await waitForAgentRunStartWithTimeout(deps.agentManager, agentId, result.started);
      return { delivery: "started" };
    }
    return { delivery: result.disposition };
  } catch (error) {
    if (error instanceof QueueWaitingError) {
      return leftAlone("messages wait in the agent's queue");
    }
    if (error instanceof AgentTurnBusyError) {
      return leftAlone("a turn is starting or ending");
    }
    throw error;
  }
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
    const message: Message = {
      agentId,
      prompt: buildAgentPrompt(msg.text, msg.images),
      source,
      messageId: msg.messageId ?? randomUUID(),
    };
    const result = await deliver(deps, message, msg.startWhenIdle === true);
    deps.logger.info({ agentId, ...result }, "agent.steer_only");
    return result.delivery
      ? { requestId, agentId, delivery: result.delivery, reason: null, error: null }
      : { requestId, agentId, delivery: null, reason: result.reason, error: null };
  } catch (error) {
    deps.logger.error({ err: error, agentId }, "Failed to handle agent.steer_only.request");
    const message = error instanceof Error ? error.message : String(error);
    return { requestId, agentId, delivery: null, reason: null, error: message };
  }
}
