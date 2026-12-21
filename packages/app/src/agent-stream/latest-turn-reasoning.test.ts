// PATCH(expand-latest-reasoning): fork-only tests.
import { describe, expect, it } from "vitest";
import {
  reasoningExpansionSettings,
  type ReasoningExpansion,
} from "@/hooks/use-settings/reasoning-expansion";
import { createToolCallExpansion } from "@/tool-calls/expansion";
import type { StreamItem } from "@/types/stream";
import { resolveLatestTurnItemIds } from "./latest-turn-reasoning";
import { createStreamPresentation } from "./presentation";

const timestamp = new Date("2026-01-01T00:00:00.000Z");

function prompt(id: string, turnId: string): StreamItem {
  return { kind: "user_message", id, text: id, timestamp, turnId };
}

function thought(id: string, turnId: string): StreamItem {
  return { kind: "thought", id, text: id, status: "ready", timestamp, turnId };
}

function tool(id: string, turnId: string): StreamItem {
  return {
    kind: "tool_call",
    id,
    timestamp,
    turnId,
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name: "Bash",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
      },
    },
  };
}

const firstTurn = [prompt("p1", "t1"), tool("a1", "t1"), thought("r1", "t1"), tool("b1", "t1")];
const secondTurn = [prompt("p2", "t2"), tool("a2", "t2"), thought("r2", "t2"), tool("b2", "t2")];

describe("resolveLatestTurnItemIds", () => {
  it("collects the latest turn across the history and the live head", () => {
    const ids = resolveLatestTurnItemIds(
      [...firstTurn, ...secondTurn.slice(0, 2)],
      secondTurn.slice(2),
    );
    expect([...ids].sort()).toEqual(["a2", "b2", "p2", "r2"]);
  });

  it("is empty for an empty timeline", () => {
    expect(resolveLatestTurnItemIds([], []).size).toBe(0);
  });
});

describe("reasoning grouping per mode", () => {
  function presentRows(tail: StreamItem[], mode: ReasoningExpansion) {
    return createStreamPresentation()({
      transform: undefined,
      tail,
      head: [],
      display: "collapseToolCalls",
      expandedTurnHostIds: new Set<string>(),
      isTurnActive: false,
      autoExpandReasoning: reasoningExpansionSettings(mode).autoExpandReasoning,
    }).tail.map((item) => item.id);
  }

  it.each([
    ["always", ["p1", "a1", "r1", "b1"]],
    ["latestTurn", ["p1", "a1", "r1", "b1"]],
    ["never", ["p1", "a1"]],
  ] as const)("%s keeps thoughts standalone unless it is never", (mode, rows) => {
    expect(presentRows(firstTurn, mode)).toEqual(rows);
  });

  it("does not regroup an older turn on latestTurn when a new turn starts", () => {
    const before = presentRows(firstTurn, "latestTurn");
    const after = presentRows([...firstTurn, ...secondTurn], "latestTurn");
    expect(after.slice(0, before.length)).toEqual(before);
  });
});

describe("latest turn reasoning defaults", () => {
  function setUp() {
    const expansion = createToolCallExpansion();
    const notified: string[] = [];
    for (const id of ["r1", "r2"]) expansion.subscribeCall(id, () => notified.push(id));
    const reasoningOpen = (id: string) => expansion.isCallExpanded(id, true);
    return { expansion, notified, reasoningOpen };
  }

  it("collapses a thought once its turn is no longer the latest", () => {
    const { expansion, notified, reasoningOpen } = setUp();

    expansion.setLatestTurn(resolveLatestTurnItemIds(firstTurn, []));
    expect(reasoningOpen("r1")).toBe(true);
    notified.length = 0;

    expansion.setLatestTurn(resolveLatestTurnItemIds([...firstTurn, ...secondTurn], []));
    expect(reasoningOpen("r1")).toBe(false);
    expect(reasoningOpen("r2")).toBe(true);
    expect(notified.sort()).toEqual(["r1", "r2"]);
  });

  it("keeps a thought the reader opened or closed by hand", () => {
    const { expansion, reasoningOpen } = setUp();
    expansion.setLatestTurn(resolveLatestTurnItemIds(firstTurn, []));
    expansion.setCallExpanded({ callId: "r1", expanded: true, standalone: true });

    expansion.setLatestTurn(resolveLatestTurnItemIds([...firstTurn, ...secondTurn], []));
    expect(reasoningOpen("r1")).toBe(true);

    expansion.setCallExpanded({ callId: "r2", expanded: false, standalone: true });
    expect(reasoningOpen("r2")).toBe(false);
  });

  it("notifies only calls whose turn membership changed", () => {
    const { expansion, notified } = setUp();
    const latest = resolveLatestTurnItemIds([...firstTurn, ...secondTurn], []);
    expansion.setLatestTurn(latest);
    notified.length = 0;

    expansion.setLatestTurn(new Set([...latest, "c2"]));
    expect(notified).toEqual([]);
  });

  it("restores every default when the mode leaves latestTurn", () => {
    const { expansion, reasoningOpen } = setUp();
    expansion.setLatestTurn(resolveLatestTurnItemIds([...firstTurn, ...secondTurn], []));
    expansion.setLatestTurn(null);
    expect(reasoningOpen("r1")).toBe(true);
    expect(expansion.isCallExpanded("r1", false)).toBe(false);
  });
});
