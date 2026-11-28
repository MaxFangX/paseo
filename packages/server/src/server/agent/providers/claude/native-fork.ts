// PATCH(native-fork): fork-only module.
//
// Forks a Claude session through a turn's own reply. Rewind (rewind.ts) cuts before the turn,
// so there an unanswered turn falls back to an earlier one; here it has nothing to keep and is
// refused.
//
// The SDK forks by reading the transcript file, never through the Claude Code process, so a
// fork is safe while a turn runs. Naming no turn copies the transcript whole, a running turn's
// entries so far included; Claude Code resumes a copy that ends on an unanswered tool call.
import { mkdir, rename } from "node:fs/promises";
import path from "node:path";

import type { AgentTimelineItem } from "../../agent-sdk-types.js";
import { claudeProjectDir } from "./project-dir.js";
import type { ClaudeRewindSdk } from "./rewind.js";

export interface ClaudeTurnAnchor {
  userMessageId: string;
  assistantMessageId: string | null;
}

export interface ClaudeTranscriptMove {
  /** Project directory holding the source transcript, where the SDK writes the fork. */
  fromDir: string;
  toCwd: string;
  configDir: string;
}

export async function forkClaudeConversation(input: {
  sdk: ClaudeRewindSdk;
  sessionId: string;
  /** The session's transcript, which the SDK forks in place (see rewind.ts). */
  transcriptPath: string;
  turnAnchors: readonly ClaudeTurnAnchor[];
  /** Opens the last turn the fork keeps; omitted, the whole transcript is copied. */
  userMessageId?: string;
  /** Set when the fork works in another directory; its transcript moves there. */
  move?: ClaudeTranscriptMove;
}): Promise<{ sessionId: string }> {
  const fork = await input.sdk.forkSession(input.sessionId, {
    upToMessageId: input.userMessageId
      ? forkCutMessageId(input.turnAnchors, input.userMessageId)
      : undefined,
    transcriptPath: input.transcriptPath,
  });
  if (input.move) {
    await moveClaudeTranscript(fork.sessionId, input.move);
  }
  return fork;
}

/** The last transcript entry of the turn `userMessageId` opened. */
function forkCutMessageId(turnAnchors: readonly ClaudeTurnAnchor[], userMessageId: string): string {
  const anchor = turnAnchors.find((candidate) => candidate.userMessageId === userMessageId);
  if (!anchor) {
    throw new Error(`Claude fork target ${userMessageId} is not in the tracked conversation`);
  }
  if (!anchor.assistantMessageId) {
    throw new Error(`Claude fork target ${userMessageId} produced no response to keep`);
  }
  return anchor.assistantMessageId;
}

/**
 * Moves a session's transcript into another cwd's project directory. The SDK resumes a
 * transcript from any cwd and keeps appending where it found it, but Paseo reads an agent's
 * history from its own cwd's directory, so a fork that works elsewhere has to live there.
 */
export async function moveClaudeTranscript(
  sessionId: string,
  move: ClaudeTranscriptMove,
): Promise<void> {
  const toDir = await claudeProjectDir(move.toCwd, { configDir: move.configDir });
  if (toDir === move.fromDir) {
    return;
  }
  const transcript = `${sessionId}.jsonl`;
  await mkdir(toDir, { recursive: true });
  try {
    await rename(path.join(move.fromDir, transcript), path.join(toDir, transcript));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Claude fork ${sessionId} left no transcript in ${move.fromDir}`, {
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * Marks a loaded transcript's unanswered tool calls canceled, as an interrupt would. A
 * transcript is loaded before its session runs anything, so such a call is not running: a fork
 * copied it mid-flight, or its turn was cut off. Left as it is, it would show as running forever.
 */
export function cancelUnansweredToolCalls<Entry extends { item: AgentTimelineItem }>(
  entries: readonly Entry[],
): Entry[] {
  const lastIndexByCall = new Map<string, number>();
  entries.forEach(({ item }, index) => {
    if (item.type === "tool_call") lastIndexByCall.set(item.callId, index);
  });
  return entries.map((entry, index) => {
    const { item } = entry;
    const unanswered =
      item.type === "tool_call" &&
      item.status === "running" &&
      lastIndexByCall.get(item.callId) === index;
    return unanswered ? { ...entry, item: { ...item, status: "canceled", error: null } } : entry;
  });
}
