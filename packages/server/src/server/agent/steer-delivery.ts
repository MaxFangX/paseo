// PATCH(steer-delivery): fork-only module.
//
// Claude reads a steer only at its next model call, after whatever tool call is running, and an
// interrupt before then withdraws it unread. Upstream records a steer's row when the provider
// accepts it, so the row sits above work done before the read, and it stays when the steer is
// withdrawn. A session that sets `defersSteerEcho` echoes each steer once it reads it instead,
// and the manager holds the row until then and records it there. A turn that ends with steers
// withdrawn drops their rows and hands them to the host, which requeues the ones it owns
// (agent-messages/internal/steer-requeue.ts); turn_canceled lists the rest for their senders.
import type { AgentSession, AgentStreamEvent } from "./agent-sdk-types.js";

export interface WithdrawnSteerHost {
  /** Requeues the withdrawn steers the host owns, in order, and returns the IDs of the rest. */
  requeueWithdrawnSteers(
    agentId: string,
    clientMessageIds: readonly string[],
    options: { held: boolean },
  ): string[];
  /** The steer was read, or recorded on acceptance: it is never requeued. */
  forgetSteer(agentId: string, clientMessageId: string): void;
}

/** Records a held row; `turnId` is the turn the provider read the steer in. */
type RecordRow = (turnId: string | undefined) => Promise<void>;

/** The row's echo arrived, so the next call records the row instead of holding it. */
const READ = Symbol("read");

export class DeferredSteerRows {
  private readonly rows = new Map<string, Map<string, RecordRow | typeof READ>>();
  private host: WithdrawnSteerHost | null = null;

  setHost(host: WithdrawnSteerHost | null): void {
    this.host = host;
  }

  /**
   * Whether an accepted steer's row waits for its echo. `record` records it then, and is called
   * again from where the row is recorded; that second call does not wait.
   */
  defer(
    agentId: string,
    session: Pick<AgentSession, "defersSteerEcho">,
    clientMessageId: string,
    record: RecordRow,
  ): boolean {
    const rows = this.rows.get(agentId);
    if (rows?.get(clientMessageId) === READ) {
      this.drop(agentId, clientMessageId);
      return false;
    }
    if (!session.defersSteerEcho) {
      this.host?.forgetSteer(agentId, clientMessageId);
      return false;
    }
    if (rows) rows.set(clientMessageId, record);
    else this.rows.set(agentId, new Map([[clientMessageId, record]]));
    return true;
  }

  /** Records a held row where the session's echo of the steer arrived. False for other events. */
  async recordRead(agentId: string, event: AgentStreamEvent): Promise<boolean> {
    if (event.type !== "timeline" || event.item.type !== "user_message") return false;
    const { clientMessageId } = event.item;
    const rows = this.rows.get(agentId);
    const record = clientMessageId ? rows?.get(clientMessageId) : undefined;
    if (!clientMessageId || !rows || typeof record !== "function") return false;
    rows.set(clientMessageId, READ);
    this.host?.forgetSteer(agentId, clientMessageId);
    try {
      await record(event.turnId);
    } finally {
      this.drop(agentId, clientMessageId);
    }
    return true;
  }

  /**
   * Settles the steers a turn's end withdrew: drops their rows, has the host requeue its own,
   * and returns the event clients see. Only turn_canceled lists the rest.
   */
  settleWithdrawn(
    agentId: string,
    event: AgentStreamEvent,
    options: { held: boolean },
  ): AgentStreamEvent {
    if (event.type !== "turn_canceled" && event.type !== "turn_completed") return event;
    const { withdrawnSteerClientMessageIds: withdrawn, ...settled } = event;
    if (!withdrawn) return event;
    for (const clientMessageId of withdrawn) this.drop(agentId, clientMessageId);
    const unowned = this.host?.requeueWithdrawnSteers(agentId, withdrawn, options) ?? withdrawn;
    if (settled.type !== "turn_canceled" || unowned.length === 0) return settled;
    return { ...settled, withdrawnSteerClientMessageIds: unowned };
  }

  /** The agent closed: its held steers were never read. */
  forgetAgent(agentId: string): void {
    for (const clientMessageId of this.rows.get(agentId)?.keys() ?? []) {
      this.host?.forgetSteer(agentId, clientMessageId);
    }
    this.rows.delete(agentId);
  }

  private drop(agentId: string, clientMessageId: string): void {
    const rows = this.rows.get(agentId);
    if (!rows?.delete(clientMessageId) || rows.size > 0) return;
    this.rows.delete(agentId);
  }
}
