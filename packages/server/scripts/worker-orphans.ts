import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  terminateWithTreeKill,
  type ProcessTerminator,
  type TerminateWithTreeKillResult,
  type TreeKillTarget,
} from "../src/utils/tree-kill.js";

// PATCH(orphan-sweep): a crashed worker's children keep running, reparented away from it, and the
// next worker knows nothing of them. The supervisor records the worker's direct children while it
// runs and, after a crash, stops the ones that outlived it, detached ones included. A process an
// agent daemonized earlier is no longer in that agent's tree and is left alone.

const LEDGER_INTERVAL_MS = 5_000;
const SWEEP_TIMEOUT_MS = 4_000;
const ORPHAN_GRACE_MS = 2_000;
const ORPHAN_FORCE_WAIT_MS = 1_000;
const EXIT_POLL_INTERVAL_MS = 50;
const PS_TIMEOUT_MS = 3_000;

const execFileAsync = promisify(execFile);

export interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

export type ProcessLister = () => Promise<ProcessRow[]>;

export type LifecycleLog = (message: string, fields?: Record<string, unknown>) => void;

export interface LedgerEntry {
  pid: number;
  command: string;
}

export interface WorkerChildLedger {
  refresh(): Promise<void>;
  close(): void;
  entries(): readonly LedgerEntry[];
}

export interface WorkerProcess {
  readonly pid?: number;
  once(event: "exit", listener: () => void): unknown;
}

export interface WorkerChildren {
  /** Stops the recorded children that outlived the crashed worker. Never rejects. */
  sweep(log: LifecycleLog): Promise<void>;
}

export interface OrphanSweepDeps {
  platform: NodeJS.Platform;
  listProcesses: ProcessLister;
  terminate: ProcessTerminator;
  intervalMs: number;
  timeoutMs: number;
}

export interface SweepInput {
  workerPid: number;
  ledger: readonly LedgerEntry[];
  listProcesses: ProcessLister;
  terminate: ProcessTerminator;
  timeoutMs: number;
  log: LifecycleLog;
}

interface OrphanReport extends LedgerEntry {
  result: TerminateWithTreeKillResult | "pending";
}

const systemDeps: OrphanSweepDeps = {
  platform: process.platform,
  listProcesses: listSystemProcesses,
  terminate: terminateWithTreeKill,
  intervalMs: LEDGER_INTERVAL_MS,
  timeoutMs: SWEEP_TIMEOUT_MS,
};

/** Records the worker's direct children until it exits. POSIX only; a no-op on Windows. */
export function recordWorkerChildren(
  worker: WorkerProcess,
  deps: OrphanSweepDeps = systemDeps,
): WorkerChildren {
  const workerPid = worker.pid;
  if (deps.platform === "win32" || workerPid === undefined) {
    return { sweep: () => Promise.resolve() };
  }

  const ledger = createWorkerChildLedger(workerPid, deps.listProcesses);
  const timer = setInterval(() => void ledger.refresh(), deps.intervalMs);
  timer.unref();
  worker.once("exit", () => {
    clearInterval(timer);
    ledger.close();
  });

  return {
    sweep: (log) =>
      sweepOrphans({
        workerPid,
        ledger: ledger.entries(),
        listProcesses: deps.listProcesses,
        terminate: deps.terminate,
        timeoutMs: deps.timeoutMs,
        log,
      }),
  };
}

export function createWorkerChildLedger(
  workerPid: number,
  listProcesses: ProcessLister,
): WorkerChildLedger {
  let entries: LedgerEntry[] = [];
  let refreshing = false;
  let closed = false;

  return {
    async refresh() {
      if (refreshing || closed) {
        return;
      }
      refreshing = true;
      try {
        const rows = await listProcesses();
        // A table read after the worker died shows its children already reparented, so it
        // must not replace the last snapshot taken while the worker lived.
        if (!closed && rows.some((row) => row.pid === workerPid)) {
          entries = rows
            .filter((row) => row.ppid === workerPid)
            .map(({ pid, command }) => ({ pid, command }));
        }
      } catch {
        // A failed listing keeps the previous snapshot.
      } finally {
        refreshing = false;
      }
    },
    close() {
      closed = true;
    },
    entries: () => entries,
  };
}

/**
 * A ledger entry is an orphan if it is still alive, no longer the worker's child, and still runs
 * the recorded command, which guards against a reused pid.
 */
export function selectOrphans(
  ledger: readonly LedgerEntry[],
  current: readonly ProcessRow[],
  workerPid: number,
): LedgerEntry[] {
  const rowsByPid = new Map(current.map((row) => [row.pid, row]));
  return ledger.filter((entry) => {
    const row = rowsByPid.get(entry.pid);
    return row !== undefined && row.ppid !== workerPid && row.command === entry.command;
  });
}

export async function sweepOrphans(input: SweepInput): Promise<void> {
  const { workerPid, log } = input;
  const orphans: OrphanReport[] = [];
  try {
    const finished = await settlesWithin(stopOrphans(input, orphans), input.timeoutMs);
    const stopped = orphans.filter(
      (orphan) => orphan.result === "terminated" || orphan.result === "killed",
    );
    log(`Stopped ${stopped.length} of ${orphans.length} orphaned worker processes`, {
      workerPid,
      orphans,
      timedOut: !finished,
    });
  } catch (error) {
    log("Orphaned worker process sweep failed", {
      workerPid,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// Fills `orphans` as it goes, so a sweep cut short by its deadline still reports them.
async function stopOrphans(input: SweepInput, orphans: OrphanReport[]): Promise<void> {
  const current = await input.listProcesses();
  const targets = selectOrphans(input.ledger, current, input.workerPid);
  await Promise.all(
    targets.map(async (target) => {
      const report: OrphanReport = { ...target, result: "pending" };
      orphans.push(report);
      report.result = await input.terminate(createPidTarget(target.pid), {
        gracefulTimeoutMs: ORPHAN_GRACE_MS,
        forceTimeoutMs: ORPHAN_FORCE_WAIT_MS,
      });
    }),
  );
}

// The deadline timer stays referenced: while the sweep runs the supervisor has no worker,
// and nothing else may be keeping its event loop alive.
async function settlesWithin(work: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([work.then(() => true), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// An orphan is not our child, so it has no exit event; its exit is polled, for no longer
// than the terminator waits.
function createPidTarget(pid: number): TreeKillTarget {
  return {
    pid,
    exitCode: null,
    signalCode: null,
    kill(signal) {
      process.kill(pid, signal);
      return true;
    },
    once(_event, listener) {
      const deadline = Date.now() + ORPHAN_GRACE_MS + ORPHAN_FORCE_WAIT_MS;
      const timer = setInterval(() => {
        const alive = isProcessAlive(pid);
        if (!alive) {
          listener();
        }
        if (!alive || Date.now() > deadline) {
          clearInterval(timer);
        }
      }, EXIT_POLL_INTERVAL_MS);
      timer.unref();
    },
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function listSystemProcesses(): Promise<ProcessRow[]> {
  const { stdout } = await execFileAsync("ps", ["-A", "-ww", "-o", "pid=,ppid=,comm="], {
    timeout: PS_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseProcessTable(stdout);
}

/** Parses `ps -o pid=,ppid=,comm=` output. The command is last because it may contain spaces. */
export function parseProcessTable(stdout: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (match) {
      rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3].trimEnd() });
    }
  }
  return rows;
}
