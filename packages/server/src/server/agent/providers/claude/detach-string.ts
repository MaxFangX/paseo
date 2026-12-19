// PATCH(stream-text-retention): fork-only.

/**
 * Copies `text` into a string of its own. V8 makes a long `slice()` a view of the string it was
 * cut from, so that string stays in memory for as long as the view does.
 */
export function detachString(text: string): string {
  const copy = Buffer.from(text, "utf8").toString("utf8");
  // A lone surrogate does not survive UTF-8; such text stays a view.
  return copy === text ? copy : text;
}
