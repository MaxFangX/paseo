// PATCH(model-output)
import { isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import type { ManagedAgent } from "./agent-manager.js";

const textDeltas = new Set([
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
]);

export interface ModelOutputReceipt {
  tracker: CodexModelOutput | undefined;
  receivedAt: number;
}

interface RootNotification {
  method: string;
  params: Record<string, unknown> | undefined;
  receivedAt: number;
  foregroundId: string | null;
  currentTurnId: string | null;
}

/** One turn/start request. Only its reply binds the Paseo ID to a native turn. */
export class CodexModelOutput {
  private nativeId?: string;
  private early: Map<string, number> | null = new Map();
  private lastAt: number | null = null;
  private notify?: (at: number) => void;

  constructor(
    private readonly foregroundId: string,
    private readonly threadId: string | null,
  ) {}

  accept(nativeId: string | undefined, currentTurnId: string | null): void {
    if (
      nativeId?.trim() &&
      this.threadId?.trim() &&
      (currentTurnId === null || currentTurnId === nativeId)
    ) {
      this.nativeId = nativeId;
      this.lastAt = this.early?.get(nativeId) ?? null;
    }
    this.early = null;
  }

  observe({ method, params, receivedAt, foregroundId, currentTurnId }: RootNotification): void {
    if (foregroundId !== this.foregroundId || !textDeltas.has(method)) return;
    // The adapter also routes missing thread IDs to the root. Require both native IDs here.
    if (!params || params.threadId !== this.threadId) return;
    const { turnId, itemId, delta } = params;
    if (
      typeof turnId !== "string" ||
      !turnId.trim() ||
      (currentTurnId !== null && currentTurnId !== turnId) ||
      typeof itemId !== "string" ||
      !itemId.trim() ||
      typeof delta !== "string" ||
      !delta.trim()
    ) {
      return;
    }
    if (this.early) {
      this.early.set(turnId, receivedAt);
    } else if (this.nativeId === turnId) {
      this.lastAt = receivedAt;
      this.notify?.(receivedAt);
    }
  }

  watch(turnId: string, notify: (at: number) => void): number | null | undefined {
    if (!this.nativeId || turnId !== this.foregroundId) return undefined;
    this.notify = notify;
    return this.lastAt;
  }
}

/** Fetches see every delta. A trailing update also reaches subscribers when a tool goes quiet. */
export function watchModelOutput(agent: ManagedAgent, publish: () => void): void {
  const turnId = agent.activeTurnId;
  agent.lastModelOutputAt = undefined;
  if (!turnId?.trim() || agent.activeForegroundTurnId !== turnId || isDelegatedAgent(agent)) return;
  let pending = false;
  agent.lastModelOutputAt = agent.session?.modelOutput?.watch(turnId, (at) => {
    if (agent.activeTurnId !== turnId || agent.lastModelOutputAt === at) return;
    agent.lastModelOutputAt = at;
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      if (agent.activeTurnId === turnId) publish();
    }, 5_000).unref();
  });
}

export function projectModelOutput(agent: ManagedAgent) {
  const at = agent.lastModelOutputAt;
  if (at === undefined || !agent.activeTurnStartedAt || isDelegatedAgent(agent)) return {};
  return { lastModelOutputAt: at === null ? null : new Date(at).toISOString() };
}
