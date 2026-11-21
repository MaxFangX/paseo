import type { ProviderUsageWindow, UsageReport } from "@getpaseo/protocol/messages";

// PATCH(usage-run-out): a usage window says how much of it is used and when it resets, which says
// nothing about whether the rest will last. Project the rate so far to the reset, so that API
// clients of `usage.list_reports` read the forecast without computing it.

/** Below this share of a window elapsed, the rate so far is too noisy to project. */
const MIN_ELAPSED_SHARE = 0.1;

/** The report with every window projected from its reading: `observedAt`, or else `now`. */
export function withRunOuts(report: UsageReport, now: number): UsageReport {
  if (report.status !== "available") return report;
  const observedAt = Date.parse(report.observedAt ?? "");
  const readAt = Number.isNaN(observedAt) ? now : observedAt;
  return { ...report, windows: report.windows.map((window) => withRunOut(window, readAt)) };
}

/**
 * Marks a window that runs out before it resets if the rest is spent at the average rate so far:
 * `runsOutAt` is when it reaches 100%, and `shortfallPct` is how far past 100% it would be at the
 * reset. A window on pace to last, already spent, or of unknown length or timing is returned
 * unchanged.
 */
export function withRunOut<T extends ProviderUsageWindow>(window: T, now: number = Date.now()): T {
  const { usedPct, durationSeconds } = window;
  const resetsAt = Date.parse(window.resetsAt ?? "");
  if (
    typeof usedPct !== "number" ||
    usedPct <= 0 ||
    usedPct >= 100 ||
    !durationSeconds ||
    Number.isNaN(resetsAt)
  ) {
    return window;
  }

  const windowMs = durationSeconds * 1000;
  const elapsedMs = windowMs - (resetsAt - now);
  if (elapsedMs < windowMs * MIN_ELAPSED_SHARE || elapsedMs >= windowMs) return window;

  const projectedPct = (usedPct * windowMs) / elapsedMs;
  if (projectedPct <= 100) return window;

  const msToRunOut = ((100 - usedPct) * elapsedMs) / usedPct;
  return {
    ...window,
    runsOutAt: new Date(now + msToRunOut).toISOString(),
    shortfallPct: Math.round(projectedPct - 100),
  };
}
