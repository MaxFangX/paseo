import { afterEach, expect, test, vi } from "vitest";
import type { ProviderUsageWindow, UsageReportEntry } from "@getpaseo/protocol/messages";
import { UsageSourceRegistry } from "./index.js";
import { withRunOut, withRunOuts } from "./run-out.js";

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const SESSION_SECONDS = 5 * 3600;

afterEach(() => {
  vi.useRealTimers();
});

function session(usedPct: number | null, hoursToReset: number | null): ProviderUsageWindow {
  return {
    id: "five_hour",
    label: "Session",
    usedPct,
    durationSeconds: SESSION_SECONDS,
    resetsAt: hoursToReset === null ? null : new Date(NOW + hoursToReset * HOUR).toISOString(),
  };
}

test("a window spent faster than it refills runs out before the reset", () => {
  // 60% in the first two hours of five: 100% after 3h20m, 150% by the reset.
  expect(withRunOut(session(60, 3), NOW)).toEqual({
    ...session(60, 3),
    runsOutAt: "2026-11-20T13:20:00.000Z",
    shortfallPct: 50,
  });
});

test("a weekly window is projected over seven days", () => {
  // 91% with four days left: three days in, 9% more lasts about seven hours.
  const weekly = { ...session(91, 96), id: "weekly", label: "Weekly", durationSeconds: 7 * 86400 };
  const projected = withRunOut(weekly, NOW);
  expect(projected.runsOutAt).toBe("2026-11-20T19:07:15.164Z");
  expect(projected.shortfallPct).toBe(112);
});

test.each([
  ["on pace to last", session(30, 3)],
  ["exactly on pace", session(40, 3)],
  ["already spent", session(100, 3)],
  ["unused", session(0, 3)],
  ["without a percent", session(null, 3)],
  ["without a reset time", session(60, null)],
  ["without a length", { ...session(60, 3), durationSeconds: undefined }],
  ["past its reset", session(60, -1)],
  ["resetting later than its length allows", session(60, 6)],
])("a window %s is left alone", (_name, window) => {
  expect(withRunOut(window, NOW)).toBe(window);
});

test("a window that has barely started is not projected", () => {
  // 20 minutes in, under a tenth of the window: 10% so far says little about the rest.
  const window = session(10, 4 + 40 / 60);
  expect(withRunOut(window, NOW)).toBe(window);
  // Half an hour in, the same rate is projected.
  expect(withRunOut(session(15, 4.5), NOW).shortfallPct).toBe(50);
});

test("a report that returns a previous reading is projected from that reading", () => {
  // Read an hour ago, 60% with four hours to go: one hour in, so it runs out 40 minutes later.
  const report = withRunOuts(
    {
      status: "available",
      observedAt: new Date(NOW - HOUR).toISOString(),
      windows: [session(60, 3)],
    },
    NOW,
  );
  expect(report).toMatchObject({ windows: [{ runsOutAt: "2026-11-20T11:40:00.000Z" }] });
});

test("a fetched report is projected, and a live reading merged into it is projected again", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const registry = new UsageSourceRegistry(() => Date.now(), 300_000, undefined, {
    hasAgent: (id) => id === "working",
    usageSession: (id) =>
      id === "working"
        ? { provider: "claude", env: { HOME: "/work" }, sessionKey: "launch-1" }
        : null,
  });
  registry.register({
    id: "claude",
    label: "Claude",
    discover: async () => [{ key: "work", input: "work" }],
    fetch: async () => ({ status: "available", windows: [session(60, 3)] }),
  });
  const announced: UsageReportEntry[] = [];
  registry.subscribe((entry) => announced.push(entry));

  const [fetched] = await registry.listReports();
  expect(fetched?.report).toMatchObject({
    windows: [{ runsOutAt: "2026-11-20T13:20:00.000Z", shortfallPct: 50 }],
  });

  // Half an hour later the agent sees 90%: 2.5 hours in, the last 10% lasts under 17 minutes.
  vi.setSystemTime(NOW + HOUR / 2);
  await registry.observeUsage("working", {
    sourceId: "claude",
    windows: [{ id: "five_hour", label: "Session", usedPct: 90 }],
  });
  expect(announced.at(-1)?.report).toMatchObject({
    windows: [{ usedPct: 90, runsOutAt: "2026-11-20T12:46:40.000Z", shortfallPct: 80 }],
  });
});
