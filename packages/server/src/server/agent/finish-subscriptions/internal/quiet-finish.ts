// PATCH(quiet-finish): fork-only.

/**
 * Whether a message has a line that starts with `DONE:`, the line the orchestration skill asks a
 * worker to end its work with. Leading whitespace, a list or quote marker, and Markdown emphasis
 * around the word are allowed; the word itself is matched in capitals.
 */
export function hasDoneLine(message: string | null | undefined): boolean {
  return message ? /^[\t >*_`-]*DONE[*_`]*:/m.test(message) : false;
}
