// PATCH(agent-move): fork-only module.
//
// Claude Code keeps a session's transcript in the project directory of the cwd it started in,
// and its subagents' transcripts in a directory of the session's name beside it. Paseo reads an
// agent's history from its own cwd's directory first, so an agent that moves to another cwd
// takes them along.
import { mkdir, rename } from "node:fs/promises";
import path from "node:path";

import { claudeProjectDir } from "./project-dir.js";

export interface ClaudeTranscriptMove {
  /** The project directory that holds the transcript now. */
  fromDir: string;
  toCwd: string;
  configDir: string;
}

/** Moves a session's transcript, and its subagents' if any, into `toCwd`'s project directory. */
export async function moveClaudeTranscript(
  sessionId: string,
  move: ClaudeTranscriptMove,
): Promise<void> {
  const toDir = await claudeProjectDir(move.toCwd, { configDir: move.configDir });
  if (toDir === move.fromDir) {
    return;
  }
  await mkdir(toDir, { recursive: true });
  try {
    await rename(
      path.join(move.fromDir, `${sessionId}.jsonl`),
      path.join(toDir, `${sessionId}.jsonl`),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Claude session ${sessionId} left no transcript in ${move.fromDir}`, {
        cause: error,
      });
    }
    throw error;
  }
  try {
    await rename(path.join(move.fromDir, sessionId), path.join(toDir, sessionId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
