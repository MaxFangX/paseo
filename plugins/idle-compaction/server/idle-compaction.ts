import type { IdleCompactionSettings, ProviderSettings } from "../shared/settings.js";

/** The part of an agent handle that idle compaction reads and drives. */
export interface IdleAgent {
  readonly status: string | null;
  readonly archivedAt: string | null;
  readonly pendingPermissions: readonly unknown[] | null;
  readonly lastUsage: { contextWindowUsedTokens?: number } | null;
  readonly metadata: Readonly<Record<string, unknown>> | null;
  current(): { provider?: string; lastResponseAt?: string | null } | null;
  refresh(): Promise<unknown>;
  send(text: string, options: { activeTurnBehavior: "steer" }): Promise<unknown>;
}

/**
 * At this idle time the daemon closes an agent's runtime (idle-runtime-cleanup, 60 minutes after
 * its last activity), which a compaction sent while it closes would start again. Claude's prompt
 * cache lasts as long; past it, a compaction re-writes the whole context itself.
 */
const MAX_IDLE_MS = 60 * 60_000;

/** `DEFERRED_PROVIDER_SWITCH_KEY` from `@getpaseo/protocol`, which plugins can't import. */
const DEFERRED_SWITCH_KEY = "paseo.deferredProviderSwitch";

/** The settings for a provider's agents, or none for a provider that is never compacted. */
function providerSettings(
  settings: IdleCompactionSettings,
  provider: string,
): ProviderSettings | undefined {
  if (provider === "claude") return settings;
  if (provider === "codex") return settings.codex;
  return undefined;
}

/**
 * Whether a switch waits for the agent's next message. That switch hands the new provider a
 * summary of Paseo's own timeline, so a compaction before it saves nothing. A failed one is not
 * retried until it is set again.
 */
function switchPending(agent: IdleAgent): boolean {
  const deferred = agent.metadata?.[DEFERRED_SWITCH_KEY];
  return typeof deferred === "object" && deferred !== null && !("failure" in deferred);
}

interface Dependencies {
  settings(): IdleCompactionSettings;
  agent(agentId: string): IdleAgent;
  log(message: string): void;
}

/**
 * Compacts a large Claude or Codex agent once it has been idle for a while. For Claude it races
 * the prompt cache: once the cache expires, the next request re-writes the whole context at the
 * cache-write price, while a compaction before then reads it at the cache-read price and leaves a
 * small context to re-write.
 */
export function createIdleCompaction(deps: Dependencies) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  // Agents whose running turn is a compaction sent from here.
  const compacting = new Set<string>();
  let closed = false;

  function cancel(agentId: string): void {
    clearTimeout(timers.get(agentId));
    timers.delete(agentId);
  }

  /**
   * Times the idle period from the provider's last answer, which a turn refused for a usage limit
   * leaves alone, or from now when the daemon does not report it.
   */
  async function arm(agentId: string, provider: string, idleMs: number): Promise<void> {
    const agent = deps.agent(agentId);
    await agent.refresh();
    if (closed) return;
    const respondedAt = Date.parse(agent.current()?.lastResponseAt ?? "");
    const elapsed = Number.isNaN(respondedAt) ? 0 : Date.now() - respondedAt;
    // Another turn end may have armed a timer while this one refreshed.
    cancel(agentId);
    if (Math.max(elapsed, idleMs) >= MAX_IDLE_MS) return;
    const timer = setTimeout(
      () => {
        timers.delete(agentId);
        compactIfIdle(agentId, provider).catch((error) =>
          deps.log(`Idle compaction of agent ${agentId} failed: ${String(error)}`),
        );
      },
      Math.max(0, idleMs - elapsed),
    );
    timers.set(agentId, timer);
  }

  async function compactIfIdle(agentId: string, provider: string): Promise<void> {
    const settings = providerSettings(deps.settings(), provider);
    if (!settings?.enabled) return;
    const agent = deps.agent(agentId);
    await agent.refresh();
    if (agent.status !== "idle" || agent.archivedAt || agent.pendingPermissions?.length) return;
    // Check after refresh so pause and resume both apply to an already armed timer.
    if (agent.metadata?.["paseo.idleCompactionPaused"] === true) return;
    // The agent moved to another provider, or moves with its next message.
    if (agent.current()?.provider !== provider || switchPending(agent)) return;
    const used = agent.lastUsage?.contextWindowUsedTokens ?? 0;
    if (used <= settings.thresholdTokens) return;

    deps.log(`Compacting idle ${provider} agent ${agentId} at ${used} tokens`);
    // Codex compacts outside the turn queue, in a turn of its own. Should it fail to start that
    // turn, the agent's next turn end is taken for this one's, and that idle period goes unwatched.
    compacting.add(agentId);
    try {
      // Should a Claude turn have started since the refresh, steering leaves it running.
      await agent.send("/compact", { activeTurnBehavior: "steer" });
    } catch (error) {
      compacting.delete(agentId);
      throw error;
    }
  }

  return {
    turnStarted: cancel,
    async turnEnded(agentId: string, provider: string): Promise<void> {
      cancel(agentId);
      // One compaction per idle period: its own turn's end does not arm another.
      if (compacting.delete(agentId)) return;
      const settings = providerSettings(deps.settings(), provider);
      if (!settings?.enabled) return;
      await arm(agentId, provider, settings.idleMinutes * 60_000).catch((error) =>
        deps.log(`Idle compaction of agent ${agentId} could not be armed: ${String(error)}`),
      );
    },
    forget(agentId: string): void {
      cancel(agentId);
      compacting.delete(agentId);
    },
    close(): void {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      compacting.clear();
    },
  };
}
