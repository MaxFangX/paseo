// PATCH(steer-requeue): fork-only module.
//
// An interrupt withdraws the steers Claude has not read yet (../../steer-delivery.ts). The queue
// puts one back at its front, in its original order, when the queue dispatched it, or when the
// request that sent it set `requeueIfWithdrawn`. Every other withdrawn steer belongs to its
// sender, which turn_canceled tells. A steer stays owned from its dispatch until it is read,
// withdrawn, or its provider records it on acceptance (it never withdraws those).
import type { PromptDispatchDisposition } from "../../agent-prompt.js";
import type { EnqueueStoreInput } from "../store.js";

/** A queued message as it was saved, without its place in the queue or its urgency. */
export type RequeuedMessage = Omit<EnqueueStoreInput, "urgency" | "held" | "insertBeforeId">;

/** Reads what a steer goes back to the queue as; a direct steer saves its images only then. */
export type ReadRequeued = () => RequeuedMessage[] | Promise<RequeuedMessage[]>;

/** Admits the messages at the front of the recipient's queue, held when a Stop withdrew them. */
type RequeueFront = (recipientId: string, steers: readonly ReadRequeued[], held: boolean) => void;

export function createSteerRequeue(requeueFront: RequeueFront) {
  /** By recipient, then by the client message ID the steer carried. */
  const owned = new Map<string, Map<string, ReadRequeued>>();

  function forget(recipientId: string, clientMessageId: string): void {
    const steers = owned.get(recipientId);
    if (!steers?.delete(clientMessageId) || steers.size > 0) return;
    owned.delete(recipientId);
  }

  return {
    /** Sends a steer the queue owns once the provider takes it; without an ID it is not owned. */
    async dispatch<Result>(input: {
      recipientId: string;
      clientMessageId: string | undefined;
      read: ReadRequeued;
      send: () => Promise<Result>;
      disposition: (result: Result) => PromptDispatchDisposition;
    }): Promise<Result> {
      const { recipientId, clientMessageId } = input;
      if (!clientMessageId) return input.send();
      const steers = owned.get(recipientId) ?? new Map<string, ReadRequeued>();
      steers.set(clientMessageId, input.read);
      owned.set(recipientId, steers);
      try {
        const result = await input.send();
        if (input.disposition(result) !== "steered") forget(recipientId, clientMessageId);
        return result;
      } catch (error) {
        forget(recipientId, clientMessageId);
        throw error;
      }
    },
    forget,
    /** Requeues the withdrawn steers the queue owns and returns the IDs of the rest. */
    requeue(
      recipientId: string,
      clientMessageIds: readonly string[],
      options: { held: boolean },
    ): string[] {
      const steers = owned.get(recipientId);
      const requeued: ReadRequeued[] = [];
      const unowned: string[] = [];
      for (const clientMessageId of clientMessageIds) {
        const read = steers?.get(clientMessageId);
        if (!read) {
          unowned.push(clientMessageId);
          continue;
        }
        requeued.push(read);
        forget(recipientId, clientMessageId);
      }
      if (requeued.length > 0) requeueFront(recipientId, requeued, options.held);
      return unowned;
    },
  };
}

/** A queued message's saved content, without what the queue adds while it waits. */
export function requeuedCopy(message: RequeuedMessage): RequeuedMessage {
  return {
    recipientId: message.recipientId,
    id: message.id,
    enqueuedAt: message.enqueuedAt,
    text: message.text,
    attachments: [...message.attachments],
    source: message.source,
    sessionMode: message.sessionMode,
    providerSwitch: message.providerSwitch,
    unarchive: message.unarchive,
    clearPendingPermissions: message.clearPendingPermissions,
    fingerprint: message.fingerprint,
  };
}
