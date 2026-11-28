// PATCH(compaction-size-after): fork-only module.
import { expect, it } from "vitest";

import { AgentTimelineItemPayloadSchema } from "./messages.js";

it("keeps a compaction's size after, which is optional", () => {
  const before = { type: "compaction", status: "completed", trigger: "auto", preTokens: 193_000 };
  const both = { ...before, postTokens: 93_000 };

  expect(AgentTimelineItemPayloadSchema.parse(before)).toEqual(before);
  expect(AgentTimelineItemPayloadSchema.parse(both)).toEqual(both);
});
