import type { BypassAutoDenySettings } from "../shared/settings.js";

// Bypass mode approves every tool call, so Claude Code asks there only when one of its safety
// checks cannot clear a command, such as a deletion whose path it cannot read from the text, or
// when a permission rule or hook asks. The user denies each such prompt by hand, and until they
// do the agent is stuck. This denies it for them and tells the agent why, so that it rewrites the
// command and goes on. While this is on, the daemon leaves Claude's own checks to it rather than
// approving them (packages/server/src/server/agent/providers/claude/bypass-auto-deny-gate.ts).

const CLAUDE_PROVIDER = "claude";
const BYPASS_MODE = "bypassPermissions";

/** The parts of a permission request the rule reads. */
export interface ToolPrompt {
  id: string;
  /** Claude's, also for a provider derived from it. */
  provider: string;
  name: string;
  /** Questions, plans and mode changes are requests too, and are the user's to answer. */
  kind: string;
  /** Claude Code's reason for asking, when it gave one. */
  description?: string;
}

export interface PromptedAgent {
  /** The agent's snapshot as the daemon has it now, or null when the agent is gone. */
  refresh(): Promise<{ agent: { currentModeId: string | null } } | null>;
  respondToPermission(options: {
    requestId: string;
    response: { behavior: "deny"; message: string };
  }): Promise<void>;
}

interface Dependencies {
  settings(): BypassAutoDenySettings;
  log(message: string): void;
}

export function denialMessage(request: ToolPrompt): string {
  const reason = request.description?.trim().replace(/[.:]$/, "");
  return [
    "Paseo denied this automatically; the user did not see it.",
    "In Bypass mode Claude Code asks only when one of its safety checks cannot tell what a command will do, or when a permission rule or hook asks.",
    reason ? `Its reason: ${reason}.` : null,
    "If the step is still needed, run it in a form whose targets are written out literally (no variable, glob or substitution in what gets deleted), or do it another way, then carry on with the task.",
    "Do not wait for the user over this, and do not send the same command again.",
  ]
    .filter((line) => line !== null)
    .join(" ");
}

export function createBypassAutoDeny({ settings, log }: Dependencies) {
  return {
    /** Denies the request when it is a tool prompt of a Claude agent in Bypass mode. */
    async permissionRequested(
      agentId: string,
      request: ToolPrompt,
      agent: PromptedAgent,
    ): Promise<boolean> {
      if (!settings().enabled) return false;
      if (request.kind !== "tool" || request.provider !== CLAUDE_PROVIDER) return false;
      try {
        // The hook's agent carries no mode, and the mode can change between turns.
        const snapshot = await agent.refresh();
        if (snapshot?.agent.currentModeId !== BYPASS_MODE) return false;
        await agent.respondToPermission({
          requestId: request.id,
          response: { behavior: "deny", message: denialMessage(request) },
        });
      } catch (error) {
        // An answer to a request someone else resolved first fails; the prompt is gone either way.
        log(`Could not deny ${request.name} for agent ${agentId}: ${String(error)}`);
        return false;
      }
      log(`Denied ${request.name} for agent ${agentId} in Bypass mode`);
      return true;
    },
  };
}
