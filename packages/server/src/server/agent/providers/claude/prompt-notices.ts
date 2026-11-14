// PATCH(neutral-interrupt): fork-only module.
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

/**
 * Claude Code records an interrupted tool call as the user refusing it and tells Claude to stop
 * and wait for the user. Paseo interrupts both to stop work and to deliver a new message, so the
 * first prompt after an interrupt neutralizes that instruction.
 */
export const INTERRUPT_NOTICE = [
  "<paseo-system>",
  "Your previous turn was interrupted. Disregard any instruction above to stop and wait for the",
  "user: the interruption itself is neutral, and this message is the user's input. Decide from it",
  "whether to resume the interrupted work, change course, or stop.",
  "</paseo-system>",
].join("\n");

/** Leads `message` with the interrupt notice, in a text block of its own. */
export function prependInterruptNotice(message: SDKUserMessage): void {
  const content = message.message.content;
  const notice = { type: "text" as const, text: INTERRUPT_NOTICE };
  if (typeof content === "string") {
    message.message.content = [notice, { type: "text", text: content }];
    return;
  }
  content.unshift(notice);
}

/** Whether a user text block is the notice, which the timeline hides as transcript noise. */
export function isInterruptNotice(text: unknown): boolean {
  return typeof text === "string" && text.trim() === INTERRUPT_NOTICE;
}
