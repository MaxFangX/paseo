// PATCH(native-fork): fork-only module.
//
// Forking a Codex thread after a turn is rewinding a copy of it to the following turn, so the
// rewind path does the work and the copy's id is captured instead of rebinding the session.
// Naming no turn copies the thread as it stands.
import type { CodexThreadForkParams } from "./app-server-transport.js";
import {
  type CodexRewindClient,
  type CodexUserMessageTurnIndex,
  revertCodexConversation,
} from "./rewind.js";

export interface ForkCodexConversationInput {
  client: CodexRewindClient & Required<Pick<CodexRewindClient, "forkThread">>;
  threadId: string | null;
  cwd: string | null;
  model: string | null;
  serviceTier: string | null;
  config: Record<string, unknown> | null;
  developerInstructions?: string;
  userMessageTurns: CodexUserMessageTurnIndex;
  /** In the last native turn the fork keeps; omitted, every turn is kept. */
  userMessageId?: string;
  threadRollbackAvailable: boolean;
}

/** Forks the thread through the native turn `userMessageId` is in; returns the copy's id. */
export async function forkCodexConversation(input: ForkCodexConversationInput): Promise<string> {
  const { client, threadId } = input;
  if (!threadId) {
    throw new Error("Codex thread is not ready for forking");
  }

  const nextUserMessageId = firstDroppedUserMessageId(input.userMessageTurns, input.userMessageId);
  if (nextUserMessageId !== undefined) {
    let forkedThreadId = threadId;
    await revertCodexConversation({
      ...input,
      threadId,
      messageId: nextUserMessageId,
      setThreadId: (id) => {
        forkedThreadId = id;
      },
    });
    return forkedThreadId;
  }

  // As in rewind.ts: Codex does not carry the parent thread's config into a fork, and the
  // new agent reads the copy through paged history, not the fork reply.
  const params: CodexThreadForkParams = {
    threadId,
    cwd: input.cwd,
    model: input.model,
    serviceTier: input.serviceTier,
    ...(input.config ? { config: input.config } : {}),
    ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
    excludeTurns: true,
    persistExtendedHistory: true,
  };
  const forked = await client.forkThread(params);
  return forked.thread.id;
}

/**
 * The user message opening the first native turn after the one `userMessageId` is in; undefined
 * when that turn is the last or none is named. A message steered into a turn shares its turn id,
 * so it stays.
 */
function firstDroppedUserMessageId(
  userMessageTurns: CodexUserMessageTurnIndex,
  userMessageId: string | undefined,
): string | undefined {
  if (userMessageId === undefined) {
    return undefined;
  }
  const target = userMessageTurns.resolve(userMessageId);
  if (target === null) {
    throw new Error(`Codex could not find user message ${userMessageId} in the current thread`);
  }
  const messages = userMessageTurns.list();
  const turnId = target.turnId;
  return messages
    .slice(target.index + 1)
    .find((message) => turnId === null || message.turnId !== turnId)?.messageId;
}
