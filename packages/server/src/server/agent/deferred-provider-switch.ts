// PATCH(deferred-provider-switch): fork-only module.
//
// Consumes the deferred provider switch that `@getpaseo/protocol/deferred-provider-switch` stores
// on an agent. The next message that starts a turn on the idle agent starts it on the new provider,
// through the switch the composer runs, so the agent keeps its id and history. A message that
// joins a running turn, a slash command, or a structured run leaves the switch waiting.
//
// A switch that fails before the agent moves is marked failed on the agent and not retried until
// it is set again; the message goes to the current provider. Once the agent has moved, the switch
// is cleared (see `startProviderSwitchTurn`), and a failed first turn fails the message as any
// failed turn start does.
//
// A switch can be set or cleared while one is being made: the switch holds the agent's lifecycle
// lane while the provider opens. So the clear and the failure mark each write only if the agent
// still has the switch they end, and a change made meanwhile stands.
import {
  DEFERRED_PROVIDER_SWITCH_KEY,
  readDeferredProviderSwitch,
  type AgentProviderSetDeferredSwitchRequestMessage,
  type AgentProviderSetDeferredSwitchResponseMessage,
  type DeferredProviderSwitch,
} from "@getpaseo/protocol/deferred-provider-switch";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Logger } from "pino";

import { isCommand } from "./agent-messages/delivery.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import type { AgentStorage } from "./agent-storage.js";
import {
  AgentAlreadyOnProviderError,
  AgentManagerShuttingDownError,
  AgentProviderSwitchStartError,
  type AgentManager,
  type ManagedAgent,
} from "./agent-manager.js";
import {
  AgentTurnBusyError,
  type PromptDispatchResult,
  type SendPromptToAgentParams,
} from "./agent-prompt.js";
import { applySettings, startProviderSwitchTurn } from "./provider-switch-turn.js";

export type DeferredSwitchDispatch = Pick<
  SendPromptToAgentParams,
  | "agentManager"
  | "agentStorage"
  | "agentId"
  | "prompt"
  | "uploadedImages"
  | "publishPromptBeforeTurnStart"
  | "runOptions"
  | "beforeDispatch"
  | "admit"
  | "onDispatch"
  | "skipDeferredProviderSwitch"
  | "logger"
>;

/**
 * Start the agent's turn on its deferred provider. Null when the message should go to the agent as
 * it is: it has no deferred switch, the message doesn't start a turn of its own, the switch failed
 * before moving the agent, or the agent was already on the provider and took the settings.
 */
export async function dispatchDeferredProviderSwitch(
  params: DeferredSwitchDispatch,
): Promise<(PromptDispatchResult & { agent: ManagedAgent }) | null> {
  const pending = await readPendingSwitch(params);
  if (!pending) return null;
  const { deferred, fromProvider } = pending;
  if (deferred.provider === fromProvider) {
    await applyOnCurrentProvider(params, deferred);
    return null;
  }
  // A withdrawn message must not move the agent; the caller reports the withdrawal.
  if (params.admit?.() === false) return null;

  const { agentManager, agentId, logger } = params;
  logger.info(
    { agentId, fromProvider, toProvider: deferred.provider },
    "agent.deferred_switch.start",
  );
  try {
    const switched = await startProviderSwitchTurn({
      agentManager,
      logger,
      agentId,
      providerSwitch: deferred,
      endsDeferredSwitch: deferred,
      prompt: params.prompt,
      uploadedImages: params.uploadedImages,
      messageId: params.runOptions?.clientMessageId ?? randomUUID(),
      beforeDispatch: params.beforeDispatch,
      admit: params.admit,
      publishPromptBeforeTurnStart: params.publishPromptBeforeTurnStart,
    });
    params.onDispatch?.(switched.disposition);
    return switched;
  } catch (error) {
    return recoverFromSwitchError(params, deferred, error);
  }
}

/** The agent's deferred switch, if it has one to make and the message starts a turn of its own. */
async function readPendingSwitch(params: DeferredSwitchDispatch) {
  if (params.skipDeferredProviderSwitch) return null;
  const agent = await liveOrStored(params.agentManager, params.agentStorage, params.agentId);
  const deferred = readDeferredProviderSwitch(agent?.metadata);
  if (!deferred || deferred.failure || !startsOwnTurn(params)) return null;
  return { deferred, fromProvider: agent?.provider };
}

/** The agent's deferred switch: the live agent's, or a closed agent's record's. */
export async function readAgentDeferredSwitch(
  agentManager: Pick<AgentManager, "getAgent">,
  agentStorage: Pick<AgentStorage, "get">,
  agentId: string,
): Promise<DeferredProviderSwitch | null> {
  return readDeferredProviderSwitch(
    (await liveOrStored(agentManager, agentStorage, agentId))?.metadata,
  );
}

async function liveOrStored(
  agentManager: Pick<AgentManager, "getAgent">,
  agentStorage: Pick<AgentStorage, "get">,
  agentId: string,
) {
  return agentManager.getAgent(agentId) ?? (await agentStorage.get(agentId));
}

/** Rethrows once the agent has moved; otherwise the message goes to the agent as it is. */
async function recoverFromSwitchError(
  params: DeferredSwitchDispatch,
  deferred: DeferredProviderSwitch,
  error: unknown,
): Promise<null> {
  // The agent moved and the message failed to start there, as a turn start can fail anywhere.
  if (error instanceof AgentProviderSwitchStartError) throw error.cause;
  if (error instanceof AgentAlreadyOnProviderError) {
    await applyOnCurrentProvider(params, deferred);
    return null;
  }
  // Not the switch's fault: the agent started running, or the daemon is stopping.
  if (error instanceof AgentTurnBusyError || error instanceof AgentManagerShuttingDownError) {
    return null;
  }
  const { agentManager, agentId, logger } = params;
  logger.warn(
    { err: error, agentId, toProvider: deferred.provider },
    "agent.deferred_switch.failed",
  );
  await markFailed(agentManager, agentId, deferred, error, logger);
  return null;
}

/**
 * Clear the agent's deferred switch `ended`, as a switch that moved the agent or chose its provider
 * ends it. A switch set or cleared since stands. Never throws.
 */
export async function clearDeferredProviderSwitch(
  agentManager: Pick<AgentManager, "setMetadata">,
  agentId: string,
  ended: DeferredProviderSwitch | null,
  logger: Logger,
): Promise<void> {
  if (ended) await replaceDeferredSwitch(agentManager, agentId, ended, null, logger);
}

export interface SetDeferredSwitchDeps {
  agentManager: Pick<AgentManager, "getRegisteredProviderIds" | "setMetadata">;
  resolveAgentId: (
    identifier: string,
  ) => Promise<{ ok: true; agentId: string } | { ok: false; error: string }>;
  logger: Logger;
  now?: () => Date;
}

type SetDeferredSwitchPayload = AgentProviderSetDeferredSwitchResponseMessage["payload"];

/** Set or clear the deferred switch on each requested agent. Loads no agent. */
export async function buildSetDeferredSwitchResponse(
  deps: SetDeferredSwitchDeps,
  msg: AgentProviderSetDeferredSwitchRequestMessage,
): Promise<SetDeferredSwitchPayload> {
  const { requestId, agentIds, target } = msg;
  // Models are not checked: a provider may run models its catalog doesn't list yet.
  if (target && !deps.agentManager.getRegisteredProviderIds().includes(target.provider)) {
    return { requestId, results: [], error: `Unknown provider: ${target.provider}` };
  }
  // JSON round-trip drops unset fields; every value came over the wire as JSON.
  const value: JsonValue = target
    ? JSON.parse(
        JSON.stringify({ ...target, requestedAt: (deps.now?.() ?? new Date()).toISOString() }),
      )
    : null;

  const results: SetDeferredSwitchPayload["results"] = [];
  for (const identifier of agentIds) {
    results.push(await setOne(deps, identifier, value));
  }
  return { requestId, results, error: null };
}

async function setOne(
  deps: SetDeferredSwitchDeps,
  identifier: string,
  value: JsonValue,
): Promise<SetDeferredSwitchPayload["results"][number]> {
  const resolved = await deps.resolveAgentId(identifier);
  if (!resolved.ok) return { agentId: identifier, deferredSwitch: null, error: resolved.error };
  const { agentId } = resolved;
  try {
    const metadata = await deps.agentManager.setMetadata(agentId, {
      [DEFERRED_PROVIDER_SWITCH_KEY]: value,
    });
    return { agentId, deferredSwitch: readDeferredProviderSwitch(metadata), error: null };
  } catch (error) {
    deps.logger.warn({ err: error, agentId }, "Failed to set deferred provider switch");
    const message = error instanceof Error ? error.message : String(error);
    return { agentId, deferredSwitch: null, error: message };
  }
}

/** A message that joins a running turn, runs a command, or asks for a structured run. */
function startsOwnTurn({ agentManager, agentId, prompt, runOptions }: DeferredSwitchDispatch) {
  if (agentManager.hasInFlightRun(agentId)) return false;
  if (runOptions?.outputSchema || runOptions?.resumeFrom || runOptions?.maxThinkingTokens) {
    return false;
  }
  return !isCommand(prompt);
}

/** The agent is on the provider already: it takes the settings, and the message goes as usual. */
async function applyOnCurrentProvider(
  { agentManager, agentStorage, agentId, logger }: DeferredSwitchDispatch,
  deferred: DeferredProviderSwitch,
): Promise<void> {
  try {
    await ensureAgentLoaded(agentId, { agentManager, agentStorage, logger });
  } catch {
    return; // The caller loads the agent next, and reports the failure.
  }
  try {
    await applySettings(agentManager, agentId, deferred);
  } catch (error) {
    logger.warn({ err: error, agentId }, "agent.deferred_switch.settings_failed");
    await markFailed(agentManager, agentId, deferred, error, logger);
    return;
  }
  await clearDeferredProviderSwitch(agentManager, agentId, deferred, logger);
}

async function markFailed(
  agentManager: Pick<AgentManager, "setMetadata">,
  agentId: string,
  deferred: DeferredProviderSwitch,
  error: unknown,
  logger: Logger,
): Promise<void> {
  const failure = {
    message: error instanceof Error ? error.message : String(error),
    at: new Date().toISOString(),
  };
  await replaceDeferredSwitch(agentManager, agentId, deferred, { ...deferred, failure }, logger);
}

/** Write `next` over the agent's deferred switch, in its lane, if that is still `expected`. */
async function replaceDeferredSwitch(
  agentManager: Pick<AgentManager, "setMetadata">,
  agentId: string,
  expected: DeferredProviderSwitch,
  next: DeferredProviderSwitch | null,
  logger: Logger,
): Promise<void> {
  try {
    await agentManager.setMetadata(
      agentId,
      { [DEFERRED_PROVIDER_SWITCH_KEY]: next && JSON.parse(JSON.stringify(next)) },
      (metadata) => isDeepStrictEqual(readDeferredProviderSwitch(metadata), expected),
    );
  } catch (error) {
    logger.warn({ err: error, agentId }, "Failed to update deferred provider switch");
  }
}
