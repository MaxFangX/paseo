// PATCH(quiet-finish): fork-only.
//
// While a watch follows a child, upstream tells the parent of every turn the child ends: each
// wake for a build hold or a background task starts a parent turn over its whole context. Once
// the turn that answers the parent's prompt is reported, a turn the child starts on its own that
// leaves work pending reaches the parent only when it errored, was stopped, needs permission, or
// ends its work with a `DONE:` line. The turn that settles the child is still reported, as the
// first notice promised. Only a plain finish reaches this rule; the others are reported before it.
import type { FinishObservationResult } from "./observation-buffer.js";

/**
 * Whether a message has a line that starts with `DONE:`, the line the orchestration skill asks a
 * worker to end its work with. Leading whitespace, a list or quote marker, and Markdown emphasis
 * around the word are allowed; the word itself is matched in capitals.
 */
export function hasDoneLine(message: string | null | undefined): boolean {
  return message ? /^[\t >*_`-]*DONE[*_`]*:/m.test(message) : false;
}

/**
 * Whether a finished outcome that leaves work pending is a turn the child started on its own that
 * the parent need not hear of. `followingSince` is set only after the prompt's own turn has ended.
 */
export function isQuietWokenTurn(
  followingSince: string | undefined,
  outcome: FinishObservationResult,
): boolean {
  return followingSince !== undefined && !hasDoneLine(outcome.lastMessage);
}
