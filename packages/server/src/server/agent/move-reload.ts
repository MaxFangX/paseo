// PATCH(agent-move): fork-only module.
//
// What a reload does differently when it moves the agent into another workspace (see
// move-agent.ts). A plain reload passes no `workspaceId` and is unchanged.
import type { AgentSession, AgentSessionConfig } from "./agent-sdk-types.js";

export interface MoveReloadOptions {
  /** The workspace the agent moves into. */
  workspaceId?: string;
}

export const MOVE_RUNNING_AGENT = "Stop the agent before moving it";

/** A plain reload stops a running turn, but a move refuses the agent instead. */
export function refuseRunningMove(options: MoveReloadOptions | undefined): void {
  if (options?.workspaceId) {
    throw new Error(MOVE_RUNNING_AGENT);
  }
}

/** The reloaded agent keeps its workspace unless the reload moves it. */
export function reloadedWorkspaceId(
  existing: { workspaceId?: string },
  options: MoveReloadOptions | undefined,
): string | undefined {
  return options?.workspaceId ?? existing.workspaceId;
}

/**
 * Moves provider state bound to the old cwd, once the old runtime has released it and before the
 * new one looks for it: an open runtime writes into its original path as it shuts down.
 */
export async function moveReloadedSession(
  existing: { cwd: string; session: AgentSession },
  overrides: Partial<AgentSessionConfig> | undefined,
): Promise<void> {
  const cwd = overrides?.cwd;
  if (cwd && cwd !== existing.cwd) {
    await existing.session.moveConversation?.({ cwd });
  }
}
