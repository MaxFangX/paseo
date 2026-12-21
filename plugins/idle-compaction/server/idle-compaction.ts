import type { IdleCompactionSettings } from "../shared/settings.js";

/** The part of an agent handle that idle compaction reads and drives. */
export interface IdleAgent {
  readonly status: string | null;
  readonly archivedAt: string | null;
  readonly pendingPermissions: readonly unknown[] | null;
  readonly lastUsage: { contextWindowUsedTokens?: number } | null;
  current(): { lastResponseAt?: string | null } | null;
  refresh(): Promise<unknown>;
  send(text: string, options: { activeTurnBehavior: "steer" }): Promise<unknown>;
}

/** Claude's prompt cache lifetime. */
const CACHE_TTL_MS = 60 * 60_000;

interface Dependencies {
  settings(): IdleCompactionSettings;
  agent(agentId: string): IdleAgent;
  log(message: string): void;
}

/**
 * Compacts a large Claude agent shortly before its prompt cache expires. The next request to an
 * agent whose cache has expired re-writes its whole context at the cache-write price; a compaction
 * while the cache is warm reads it at the cache-read price, and leaves a small context to re-write.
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
   * leaves alone, or from now when the daemon does not report it. Past the cache's lifetime there
   * is nothing left to save: a compaction then re-writes the whole context itself. That is also
   * when the daemon closes an idle runtime (idle-runtime-cleanup, 60 minutes after the agent's
   * last activity), which a compaction sent while it closes would start again.
   */
  async function arm(agentId: string, idleMs: number): Promise<void> {
    const agent = deps.agent(agentId);
    await agent.refresh();
    if (closed) return;
    const respondedAt = Date.parse(agent.current()?.lastResponseAt ?? "");
    const elapsed = Number.isNaN(respondedAt) ? 0 : Date.now() - respondedAt;
    // Another turn end may have armed a timer while this one refreshed.
    cancel(agentId);
    if (Math.max(elapsed, idleMs) >= CACHE_TTL_MS) return;
    const timer = setTimeout(
      () => {
        timers.delete(agentId);
        compactIfIdle(agentId).catch((error) =>
          deps.log(`Idle compaction of agent ${agentId} failed: ${String(error)}`),
        );
      },
      Math.max(0, idleMs - elapsed),
    );
    timers.set(agentId, timer);
  }

  async function compactIfIdle(agentId: string): Promise<void> {
    const settings = deps.settings();
    if (!settings.enabled) return;
    const agent = deps.agent(agentId);
    await agent.refresh();
    if (agent.status !== "idle" || agent.archivedAt || agent.pendingPermissions?.length) return;
    const used = agent.lastUsage?.contextWindowUsedTokens ?? 0;
    if (used <= settings.thresholdTokens) return;

    deps.log(`Compacting idle agent ${agentId} at ${used} tokens`);
    compacting.add(agentId);
    try {
      // Should a turn have started since the refresh, steering leaves it running.
      await agent.send("/compact", { activeTurnBehavior: "steer" });
    } catch (error) {
      compacting.delete(agentId);
      throw error;
    }
  }

  return {
    turnStarted: cancel,
    async turnEnded(agentId: string): Promise<void> {
      cancel(agentId);
      // One compaction per idle period: its own turn's end does not arm another.
      if (compacting.delete(agentId)) return;
      const settings = deps.settings();
      if (!settings.enabled) return;
      await arm(agentId, settings.idleMinutes * 60_000).catch((error) =>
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
