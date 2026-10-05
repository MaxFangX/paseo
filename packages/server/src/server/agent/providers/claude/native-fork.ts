// PATCH(native-fork): fork-only module.
//
// Forks a Claude session through a turn's own reply. Rewind (rewind.ts) cuts before the turn,
// so there an unanswered turn falls back to an earlier one; here it has nothing to keep and is
// refused.
import { type ClaudeTranscriptMove, moveClaudeTranscript } from "./move-transcript.js";
import type { ClaudeRewindSdk } from "./rewind.js";

export interface ClaudeTurnAnchor {
  userMessageId: string;
  assistantMessageId: string | null;
}

export async function forkClaudeConversation(input: {
  sdk: ClaudeRewindSdk;
  sessionId: string;
  /** The session's transcript, which the SDK forks in place (see rewind.ts). */
  transcriptPath: string;
  turnAnchors: readonly ClaudeTurnAnchor[];
  userMessageId: string;
  /** Set when the fork works in another directory; its transcript moves there. */
  move?: ClaudeTranscriptMove;
}): Promise<{ sessionId: string }> {
  const anchor = input.turnAnchors.find(
    (candidate) => candidate.userMessageId === input.userMessageId,
  );
  if (!anchor) {
    throw new Error(`Claude fork target ${input.userMessageId} is not in the tracked conversation`);
  }
  if (!anchor.assistantMessageId) {
    throw new Error(`Claude fork target ${input.userMessageId} produced no response to keep`);
  }
  const fork = await input.sdk.forkSession(input.sessionId, {
    upToMessageId: anchor.assistantMessageId,
    transcriptPath: input.transcriptPath,
  });
  // The SDK writes the fork beside the source transcript, and Claude Code keeps appending where
  // it found it, but Paseo reads an agent's history from its own cwd's project directory.
  if (input.move) {
    await moveClaudeTranscript(fork.sessionId, input.move);
  }
  return fork;
}
