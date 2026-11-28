// PATCH(steer-only): fork-only module.
//
// A send that joins the agent's running turn or does nothing. Every other send that steers
// falls back to replacing the turn when the provider refuses the steer (a slash command to
// Claude, a Codex turn that is not steerable, a provider that cannot steer), and denies a waiting
// permission prompt. An unattended sender such as a notifier must do neither, and cannot see
// those states from outside to steer around them.
//
// By default it never loads, unarchives or wakes an agent, and reports why it left one alone.
// Asked to `startWhenIdle`, it loads the agent and starts a turn on it when nothing is under
// way. An archived agent stays archived either way.
//
// A command the provider handles outside a turn, such as Codex's `/compact`, never joins a
// running one. Asked to `startWhenIdle`, an idle agent runs it as a plain send would.
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type {
  AgentSteerOnlyRequestMessage,
  AgentSteerOnlyResponseMessage,
} from "@getpaseo/protocol/messages";

import { ensureAgentLoaded, type AgentLoaderManager } from "./agent-loading.js";
import { prepareAgentMessage } from "./agent-messages/index.js";
import { NO_TURN_RUNNING, OUT_OF_BAND, type AgentManager } from "./agent-manager.js";
import { resolvePromptSource } from "./agent-prompt.js";
import type { AgentPromptInput, AgentRunOptions, AgentStreamEvent } from "./agent-sdk-types.js";
import type { AgentStorage } from "./agent-storage.js";
import { buildAgentPrompt } from "./prompt-attachments.js";

/** How long a started turn may take to get under way, as for any send. */
const RUN_START_TIMEOUT_MS = 60_000;

export interface SteerOnlyDeps {
  agentManager: AgentLoaderManager &
    Pick<AgentManager, "steerOnly" | "startIfIdle" | "waitForAgentRunStart">;
  agentStorage: AgentStorage;
  logger: Logger;
}

type Delivery =
  | { delivery: "steered" | "started" | typeof OUT_OF_BAND }
  | { delivery: null; reason: string };

function leftAlone(reason: string): Delivery {
  return { delivery: null, reason };
}

/** Events reach clients through the manager's subscribers; the run only has to be consumed. */
async function drain(run: AsyncGenerator<AgentStreamEvent>): Promise<void> {
  for await (const _event of run) {
    // Consumed for its side effects.
  }
}

async function deliver(input: {
  deps: SteerOnlyDeps;
  agentId: string;
  prompt: AgentPromptInput;
  runOptions: AgentRunOptions;
  startWhenIdle: boolean;
}): Promise<Delivery> {
  const { deps, agentId, prompt, runOptions, startWhenIdle } = input;
  if (startWhenIdle) {
    if ((await deps.agentStorage.get(agentId))?.archivedAt) {
      return leftAlone("the agent is archived");
    }
    await ensureAgentLoaded(agentId, deps);
  }

  const steer = await deps.agentManager.steerOnly(agentId, prompt, runOptions);
  if (steer.steered) {
    return { delivery: "steered" };
  }
  if (!startWhenIdle || steer.reason !== NO_TURN_RUNNING) {
    return leftAlone(steer.reason);
  }

  const run = deps.agentManager.startIfIdle(agentId, prompt, runOptions);
  if (!run) {
    return leftAlone("a turn is starting or ending");
  }
  if (run === OUT_OF_BAND) {
    return { delivery: OUT_OF_BAND };
  }
  void drain(run).catch((error) => {
    deps.logger.error({ err: error, agentId }, "Agent stream failed");
  });
  await deps.agentManager.waitForAgentRunStart(agentId, {
    signal: AbortSignal.timeout(RUN_START_TIMEOUT_MS),
  });
  return { delivery: "started" };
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
    const result = await deliver({
      deps,
      agentId,
      prompt,
      runOptions: { clientMessageId: messageId },
      startWhenIdle: msg.startWhenIdle === true,
    });
    deps.logger.info({ agentId, ...result }, "agent.steer_only");
    const reason = result.delivery ? null : result.reason;
    return { requestId, agentId, delivery: result.delivery, reason, error: null };
  } catch (error) {
    deps.logger.error({ err: error, agentId }, "Failed to handle agent.steer_only.request");
    const message = error instanceof Error ? error.message : String(error);
    return { requestId, agentId, delivery: null, reason: null, error: message };
  }
}
