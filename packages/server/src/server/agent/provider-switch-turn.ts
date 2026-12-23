import type { UploadedImage } from "@getpaseo/protocol/agent-types";
import {
  readDeferredProviderSwitch,
  type DeferredProviderSwitch,
} from "@getpaseo/protocol/deferred-provider-switch"; // PATCH(deferred-provider-switch)
import type { QueuedProviderSwitch } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import {
  AgentAlreadyOnProviderError,
  AgentProviderSwitchStartError,
  type AgentManager,
  type ManagedAgent,
} from "./agent-manager.js";
import {
  AgentTurnBusyError,
  AgentTurnStartRejectedError,
  sendPreparedPromptToAgent,
  startAgentRun,
  type PromptDispatchResult,
  type SendPromptToAgentParams,
} from "./agent-prompt.js";
import type { AgentPromptInput } from "./agent-sdk-types.js";
// PATCH(deferred-provider-switch)
import {
  clearDeferredProviderSwitch,
  readAgentDeferredSwitch,
} from "./deferred-provider-switch.js";

export interface ProviderSwitchTurn {
  agentManager: AgentManager;
  logger: Logger;
  agentId: string;
  providerSwitch: QueuedProviderSwitch;
  prompt: AgentPromptInput;
  uploadedImages?: readonly UploadedImage[];
  messageId: string;
  /** Cut a running turn for the switch. Otherwise the switch is rejected while one runs. */
  interruptRunning?: boolean;
  /** Runs once the target provider is committed, before its first turn starts. */
  beforeDispatch?: () => Promise<void>;
  /** Claims the prompt when the target provider admits it. */
  admit?: () => boolean;
  /** Publish canonical prompt before turn_started and gate start settlement on prompt publication. */
  publishPromptBeforeTurnStart?: boolean;
  // PATCH(deferred-provider-switch): the deferred switch this switch makes. Otherwise it ends the
  // one the agent has when it moves.
  endsDeferredSwitch?: DeferredProviderSwitch;
}

/**
 * Move a chat to another provider and start the first turn there with `prompt`. A failure after
 * the move is an `AgentProviderSwitchStartError`: the chat stays on the target.
 */
export async function startProviderSwitchTurn(
  turn: ProviderSwitchTurn,
): Promise<PromptDispatchResult & { agent: ManagedAgent }> {
  const { agentManager, agentId, providerSwitch, messageId } = turn;
  let dispatch: PromptDispatchResult | undefined;
  let ended: DeferredProviderSwitch | null = null; // PATCH(deferred-provider-switch)
  const switching = agentManager.switchAgentProvider(agentId, {
    toProvider: providerSwitch.provider,
    model: providerSwitch.model,
    modeId: providerSwitch.modeId,
    thinkingOptionId: providerSwitch.thinkingOptionId,
    providerOptions: providerSwitch.providerOptions,
    prompt: turn.prompt,
    messageId,
    interruptRunning: turn.interruptRunning,
    admitFirstTurn: async (result, switchReservationToken) => {
      // PATCH(deferred-provider-switch): read in the agent's lane, which the switch holds.
      ended = turn.endsDeferredSwitch ?? readDeferredProviderSwitch(result.agent.metadata);
      try {
        await turn.beforeDispatch?.();
        dispatch = await startAgentRun(agentManager, agentId, result.handoffPrompt, turn.logger, {
          idleOnly: true,
          skipPluginReload: true,
          switchReservationToken,
          admit: turn.admit,
          publishPromptBeforeTurnStart: turn.publishPromptBeforeTurnStart,
          runOptions: {
            clientMessageId: messageId,
            ...(turn.uploadedImages?.length ? { uploadedImages: turn.uploadedImages } : {}),
          },
        });
      } catch (error) {
        throw new AgentProviderSwitchStartError(
          agentManager.getAgent(agentId) ?? result.agent,
          error,
        );
      }
    },
  });
  // PATCH(deferred-provider-switch): a switch that moves the agent ends its deferred switch.
  const switched = await switching.finally(() =>
    clearDeferredProviderSwitch(agentManager, agentId, ended, turn.logger),
  );
  if (!dispatch) throw new Error(`Provider switch for agent ${agentId} started no turn`);
  return { ...dispatch, agent: switched.agent };
}

type QueuedSwitchDispatch = Pick<
  SendPromptToAgentParams,
  | "agentManager"
  | "agentStorage"
  | "agentId"
  | "prompt"
  | "uploadedImages"
  | "publishPromptBeforeTurnStart"
  | "activeTurnBehavior"
  | "clearPendingPermissions"
  | "unarchive"
  | "logger"
> & {
  providerSwitch: QueuedProviderSwitch;
  messageId: string;
  /** Wait for the running turn to end. Otherwise the switch replaces it. */
  idleOnly: boolean;
  admit: () => boolean;
};

/**
 * Run a provider switch that waited in the message queue. A chat that already moved to the target
 * takes the prompt and the chosen settings. A switch that fails is a rejected turn start, so the
 * queue keeps the message and holds.
 */
export async function runQueuedProviderSwitch(
  queued: QueuedSwitchDispatch,
): Promise<PromptDispatchResult> {
  const { providerSwitch, messageId, ...send } = queued;
  // PATCH(deferred-provider-switch): the deferred switch a choice of the current provider ends.
  const ended = await readAgentDeferredSwitch(
    queued.agentManager,
    queued.agentStorage,
    queued.agentId,
  );
  try {
    return await startProviderSwitchTurn({
      agentManager: queued.agentManager,
      logger: queued.logger,
      agentId: queued.agentId,
      providerSwitch,
      prompt: queued.prompt,
      uploadedImages: queued.uploadedImages,
      messageId,
      interruptRunning: !queued.idleOnly,
      admit: queued.admit,
      publishPromptBeforeTurnStart: queued.publishPromptBeforeTurnStart,
    });
  } catch (error) {
    if (error instanceof AgentAlreadyOnProviderError) {
      // PATCH(deferred-provider-switch): the provider chosen here overrides a deferred one.
      await clearDeferredProviderSwitch(queued.agentManager, queued.agentId, ended, queued.logger);
      return sendPreparedPromptToAgent({
        ...send,
        skipDeferredProviderSwitch: true, // PATCH(deferred-provider-switch)
        runOptions: { clientMessageId: messageId },
        beforeDispatch: () => applySettings(queued.agentManager, queued.agentId, providerSwitch),
      });
    }
    if (error instanceof AgentTurnBusyError && queued.idleOnly) throw error;
    const cause = error instanceof AgentProviderSwitchStartError ? error.cause : error;
    throw new AgentTurnStartRejectedError(cause instanceof Error ? cause.message : String(cause), {
      cause,
    });
  }
}

// PATCH(deferred-provider-switch): exported for deferred-provider-switch.ts.
export async function applySettings(
  agentManager: AgentManager,
  agentId: string,
  { model, modeId, thinkingOptionId, providerOptions }: QueuedProviderSwitch,
): Promise<void> {
  if (model) await agentManager.setAgentModel(agentId, model);
  if (modeId) await agentManager.setAgentMode(agentId, modeId);
  if (thinkingOptionId) await agentManager.setAgentThinkingOption(agentId, thinkingOptionId);
  if (providerOptions && Object.keys(providerOptions).length > 0)
    await agentManager.setAgentOptions(agentId, providerOptions);
}
