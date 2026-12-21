// PATCH(quiet-finish): fork-only.
import { expect, it } from "vitest";

import { hasDoneLine } from "./quiet-finish.js";

it("finds a DONE: line anywhere in the message", () => {
  for (const message of [
    "DONE: 3 commits landed",
    "Report written.\n\nDONE: 3 commits landed",
    "  DONE: indented",
    "- DONE: in a list",
    "> DONE: quoted",
    "**DONE:** in bold",
    "**DONE**: bold word",
    "`DONE:` in code",
  ]) {
    expect(hasDoneLine(message), message).toBe(true);
  }
});

it("ignores DONE: that does not start a line, other casing, and no message", () => {
  for (const message of [
    "Waiting on the build; will report DONE: later",
    "done: lowercase",
    "Done: title case",
    "DONE without a colon",
    "",
    null,
    undefined,
  ]) {
    expect(hasDoneLine(message), String(message)).toBe(false);
  }
});
