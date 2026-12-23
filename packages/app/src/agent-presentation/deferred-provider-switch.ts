// PATCH(deferred-provider-switch): fork-only module.
//
// The provider switch the daemon makes on an agent's next message, kept in its metadata (see
// packages/server/src/server/agent/deferred-provider-switch.ts). An agent's tab shows the switch's
// mark in place of its provider's icon, and its composer says what it will switch to.
import {
  DEFERRED_PROVIDER_SWITCH_KEY,
  readDeferredProviderSwitch,
  type DeferredProviderSwitch,
} from "@getpaseo/protocol/deferred-provider-switch";
import ArrowRightLeft from "lucide-react-native/icons/arrow-right-left";
import { useMemo } from "react";
import { i18n } from "@/i18n/i18next";
import type { PanelDescriptor } from "@/panels/panel-registry";
import { useSessionStore } from "@/stores/session-store";

export function useDeferredProviderSwitch(
  serverId: string,
  agentId: string,
): DeferredProviderSwitch | null {
  const value = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents?.get(agentId) ?? session?.agentDetails?.get(agentId);
    return agent?.metadata?.[DEFERRED_PROVIDER_SWITCH_KEY];
  });
  return useMemo(
    () => readDeferredProviderSwitch({ [DEFERRED_PROVIDER_SWITCH_KEY]: value }),
    [value],
  );
}

/** What the switch shows the user, e.g. "Switches to Codex · gpt-6.2-sol · xhigh on the next message". */
export function describeDeferredProviderSwitch(
  deferred: DeferredProviderSwitch,
  input: { providerLabel: (provider: string) => string; isAgentRunning: boolean },
): string {
  const target = [
    input.providerLabel(deferred.provider),
    deferred.model,
    deferred.thinkingOptionId,
    deferred.modeId,
  ]
    .filter(Boolean)
    .join(" · ");
  if (deferred.failure) {
    return i18n.t("composer.deferredProviderSwitch.failed", {
      target,
      error: deferred.failure.message,
    });
  }
  return input.isAgentRunning
    ? i18n.t("composer.deferredProviderSwitch.afterTurn", { target })
    : i18n.t("composer.deferredProviderSwitch.nextMessage", { target });
}

/** An agent tab's descriptor, marked if the agent has a deferred switch. */
export function withDeferredProviderSwitch(
  descriptor: PanelDescriptor,
  deferred: DeferredProviderSwitch | null,
  providerLabel: (provider: string) => string,
): PanelDescriptor {
  if (!deferred) return descriptor;
  const notice = describeDeferredProviderSwitch(deferred, { providerLabel, isAgentRunning: false });
  return { ...descriptor, icon: ArrowRightLeft, tooltip: `${descriptor.tooltip} · ${notice}` };
}

export async function clearDeferredProviderSwitch(
  serverId: string,
  agentId: string,
): Promise<void> {
  const client = useSessionStore.getState().sessions[serverId]?.client;
  if (!client) throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
  const { results } = await client.setDeferredProviderSwitch([agentId], null);
  const error = results[0]?.error;
  if (error) throw new Error(error);
}
