// PATCH(neutral-interrupt): fork-only module. PATCH(claude-resumable-stop) adds the notice of
// resumable Task agents.
//
// A notice leads a prompt with Paseo's own context for Claude, in a text block of its own, and the
// timeline hides it as transcript noise.
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ResumableTask } from "./subagents/live-source.js";

function notice(lines: readonly string[]): string {
  return ["<paseo-system>", ...lines, "</paseo-system>"].join("\n");
}

/**
 * Claude Code records an interrupted tool call as the user refusing it and tells Claude to stop
 * and wait for the user. Paseo interrupts both to stop work and to deliver a new message, so the
 * first prompt after an interrupt neutralizes that instruction.
 */
export const INTERRUPT_NOTICE = notice([
  "Your previous turn was interrupted. Disregard any instruction above to stop and wait for the",
  "user: the interruption itself is neutral, and this message is the user's input. Decide from it",
  "whether to resume the interrupted work, change course, or stop.",
]);

const RESUMABLE_TASKS_LEAD = [
  "Paseo stopped your process while these background agents were still running. They were",
  "suspended, not cancelled: each one still accepts SendMessage and continues from its own",
  "transcript. Resume the ones whose work is unfinished instead of launching replacements.",
];
const RESUMABLE_TASKS_PREFIX = `<paseo-system>\n${RESUMABLE_TASKS_LEAD[0]}`;

/**
 * The Task agents a Stop retired with their process. On resume Claude Code reports them only as
 * `stopped`, and a reopened agent restores them as canceled, so the next prompt names them as
 * resumable. The list rides in the persistence metadata, so a reopened session still sends it.
 */
export class ResumableTaskNotice {
  /** Description by Claude task id, the id SendMessage takes. */
  private readonly tasks = new Map<string, string | undefined>();

  add(tasks: readonly ResumableTask[]): void {
    for (const task of tasks) this.tasks.set(task.taskId, task.description);
  }

  /** Reads the list `toMetadata` persisted; anything malformed is skipped. */
  restore(value: unknown): void {
    if (!Array.isArray(value)) return;
    for (const entry of value as Array<Partial<Record<keyof ResumableTask, unknown>>>) {
      if (typeof entry?.taskId !== "string") continue;
      const description = typeof entry.description === "string" ? entry.description : undefined;
      this.tasks.set(entry.taskId, description);
    }
  }

  /** Always sets the key, so an empty list replaces the one a resumed config carries. */
  toMetadata(): { claudeResumableTasks: ResumableTask[] | undefined } {
    if (this.tasks.size === 0) return { claudeResumableTasks: undefined };
    const tasks = Array.from(this.tasks, ([taskId, description]) => ({ taskId, description }));
    return { claudeResumableTasks: tasks };
  }

  /** The notice for the next prompt, once; null when no Stop retired a Task agent. */
  take(): string | null {
    if (this.tasks.size === 0) return null;
    const lines = Array.from(
      this.tasks,
      ([taskId, description]) => `- ${taskId}${description ? `: ${description}` : ""}`,
    );
    this.tasks.clear();
    return notice([...RESUMABLE_TASKS_LEAD, ...lines]);
  }
}

/** Leads `message` with `text`, in a text block of its own. */
export function prependNotice(message: SDKUserMessage, text: string): void {
  const content = message.message.content;
  const block = { type: "text" as const, text };
  if (typeof content === "string") {
    message.message.content = [block, { type: "text", text: content }];
    return;
  }
  content.unshift(block);
}

/** Whether a user text block is a notice, which the timeline hides as transcript noise. */
export function isPromptNotice(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  return (
    trimmed === INTERRUPT_NOTICE ||
    (trimmed.startsWith(RESUMABLE_TASKS_PREFIX) && trimmed.endsWith("</paseo-system>"))
  );
}
