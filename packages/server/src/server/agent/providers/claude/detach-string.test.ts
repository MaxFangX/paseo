// PATCH(stream-text-retention): fork-only.
import v8 from "node:v8";
import vm from "node:vm";
import { expect, it } from "vitest";

import { detachString } from "./detach-string.js";

v8.setFlagsFromString("--expose-gc");
const collectGarbage: () => void = vm.runInNewContext("gc");

/** Streams messages as the Claude timeline assembler does, and returns the heap its deltas hold. */
function heapHeldByDeltas(emit: (delta: string) => string): number {
  collectGarbage();
  const before = process.memoryUsage().heapUsed;

  const deltas: string[] = [];
  for (let message = 0; message < 20; message += 1) {
    let text = "";
    let emittedLength = 0;
    for (let fragment = 0; fragment < 400; fragment += 1) {
      text += `fragment ${fragment} of a streamed assistant message. `;
      deltas.push(emit(text.slice(emittedLength)));
      emittedLength = text.length;
    }
  }

  collectGarbage();
  const held = process.memoryUsage().heapUsed - before;
  // Keeps the deltas alive until the heap is read.
  expect(deltas).toHaveLength(8000);
  return held;
}

const MB = 1024 * 1024;

it("frees a streamed message from the deltas cut out of it", () => {
  // The deltas hold 0.4 MB of text. As slices they also hold every message as it stood at each
  // delta, which is about 80 MB.
  expect(heapHeldByDeltas((delta) => delta)).toBeGreaterThan(40 * MB);
  expect(heapHeldByDeltas(detachString)).toBeLessThan(10 * MB);
});

it("returns the same text", () => {
  for (const text of ["", "plain", "naïve café ☕ 🧪", "lone surrogate \ud83e at the end \udc00"]) {
    expect(detachString(text)).toBe(text);
  }
});
