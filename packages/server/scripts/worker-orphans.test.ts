import { EventEmitter } from "node:events";
import { describe, expect, test } from "vitest";
import type { ProcessTerminator } from "../src/utils/tree-kill.js";
import {
  createWorkerChildLedger,
  parseProcessTable,
  recordWorkerChildren,
  selectOrphans,
  sweepOrphans,
  type LifecycleLog,
  type ProcessRow,
} from "./worker-orphans.js";

const WORKER_PID = 500;
const CLAUDE = "/usr/local/bin/claude";
const OPENCODE = "/usr/local/bin/opencode";

function createProcessTable(initial: ProcessRow[]) {
  let rows = initial;
  let failure: Error | null = null;
  let calls = 0;
  return {
    list: async () => {
      calls += 1;
      if (failure) throw failure;
      return rows;
    },
    set(next: ProcessRow[]) {
      rows = next;
    },
    fail(error: Error) {
      failure = error;
    },
    calls: () => calls,
  };
}

function createTerminator(outcome: "terminated" | "never") {
  const terminated: number[] = [];
  const terminate: ProcessTerminator = (target) => {
    terminated.push(target.pid ?? -1);
    return outcome === "never" ? new Promise(() => undefined) : Promise.resolve("terminated");
  };
  return { terminate, terminated };
}

function createLog() {
  const lines: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  const log: LifecycleLog = (message, fields) => {
    lines.push({ message, fields });
  };
  return { log, lines };
}

const aliveWorkerTable: ProcessRow[] = [
  { pid: 1, ppid: 0, command: "launchd" },
  { pid: WORKER_PID, ppid: 400, command: "Paseo Helper" },
  { pid: 601, ppid: WORKER_PID, command: CLAUDE },
  { pid: 602, ppid: WORKER_PID, command: OPENCODE },
  { pid: 603, ppid: 601, command: "/bin/zsh" },
  { pid: 604, ppid: 1, command: "/usr/bin/caffeinate" },
];

describe("parseProcessTable", () => {
  test("keeps commands that contain spaces and skips lines that are not rows", () => {
    const stdout = [
      "    1     0 (launchd)",
      "26441 26374 /Applications/Paseo.app/Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper",
      "26465 26374 Paseo Supervisor  ",
      "",
      "garbage",
    ].join("\n");

    expect(parseProcessTable(stdout)).toEqual([
      { pid: 1, ppid: 0, command: "(launchd)" },
      {
        pid: 26441,
        ppid: 26374,
        command:
          "/Applications/Paseo.app/Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper",
      },
      { pid: 26465, ppid: 26374, command: "Paseo Supervisor" },
    ]);
  });
});

describe("worker child ledger", () => {
  test("records only the worker's direct children", async () => {
    const table = createProcessTable(aliveWorkerTable);
    const ledger = createWorkerChildLedger(WORKER_PID, table.list);

    await ledger.refresh();

    expect(ledger.entries()).toEqual([
      { pid: 601, command: CLAUDE },
      { pid: 602, command: OPENCODE },
    ]);
  });

  test("replaces the previous snapshot", async () => {
    const table = createProcessTable(aliveWorkerTable);
    const ledger = createWorkerChildLedger(WORKER_PID, table.list);
    await ledger.refresh();

    table.set([
      { pid: WORKER_PID, ppid: 400, command: "Paseo Helper" },
      { pid: 602, ppid: WORKER_PID, command: OPENCODE },
      { pid: 605, ppid: WORKER_PID, command: CLAUDE },
    ]);
    await ledger.refresh();

    expect(ledger.entries()).toEqual([
      { pid: 602, command: OPENCODE },
      { pid: 605, command: CLAUDE },
    ]);
  });

  test("keeps the previous snapshot when listing processes fails", async () => {
    const table = createProcessTable(aliveWorkerTable);
    const ledger = createWorkerChildLedger(WORKER_PID, table.list);
    await ledger.refresh();

    table.fail(new Error("ps: command not found"));
    await ledger.refresh();

    expect(ledger.entries()).toEqual([
      { pid: 601, command: CLAUDE },
      { pid: 602, command: OPENCODE },
    ]);
  });

  test("keeps the previous snapshot when the table no longer shows the worker", async () => {
    const table = createProcessTable(aliveWorkerTable);
    const ledger = createWorkerChildLedger(WORKER_PID, table.list);
    await ledger.refresh();

    table.set([
      { pid: 601, ppid: 1, command: CLAUDE },
      { pid: 602, ppid: 1, command: OPENCODE },
    ]);
    await ledger.refresh();

    expect(ledger.entries()).toEqual([
      { pid: 601, command: CLAUDE },
      { pid: 602, command: OPENCODE },
    ]);
  });

  test("discards a listing that completes after the ledger closed", async () => {
    let finishListing: (rows: ProcessRow[]) => void = () => undefined;
    const ledger = createWorkerChildLedger(
      WORKER_PID,
      () =>
        new Promise((resolve) => {
          finishListing = resolve;
        }),
    );

    const refreshed = ledger.refresh();
    ledger.close();
    finishListing(aliveWorkerTable);
    await refreshed;

    expect(ledger.entries()).toEqual([]);
  });
});

describe("selectOrphans", () => {
  const ledger = [
    { pid: 601, command: CLAUDE },
    { pid: 602, command: OPENCODE },
    { pid: 606, command: CLAUDE },
    { pid: 607, command: CLAUDE },
  ];

  test("selects entries that are alive, reparented, and run the recorded command", () => {
    const current: ProcessRow[] = [
      // Reparented to launchd: an orphan.
      { pid: 601, ppid: 1, command: CLAUDE },
      // Adopted by a subreaper: still an orphan.
      { pid: 602, ppid: 77, command: OPENCODE },
      // 606 is gone.
      // Still the dead worker's child (not yet reparented): left alone.
      { pid: 607, ppid: WORKER_PID, command: CLAUDE },
    ];

    expect(selectOrphans(ledger, current, WORKER_PID)).toEqual([
      { pid: 601, command: CLAUDE },
      { pid: 602, command: OPENCODE },
    ]);
  });

  test("skips a pid that now runs a different command", () => {
    const current: ProcessRow[] = [
      { pid: 601, ppid: 1, command: "/usr/bin/vim" },
      { pid: 602, ppid: 1, command: OPENCODE },
    ];

    expect(selectOrphans(ledger, current, WORKER_PID)).toEqual([{ pid: 602, command: OPENCODE }]);
  });
});

describe("sweepOrphans", () => {
  const ledger = [
    { pid: 601, command: CLAUDE },
    { pid: 602, command: OPENCODE },
  ];
  const afterCrash: ProcessRow[] = [
    { pid: 601, ppid: 1, command: CLAUDE },
    { pid: 602, ppid: 1, command: "/usr/bin/vim" },
    { pid: 604, ppid: 1, command: "/usr/bin/caffeinate" },
  ];

  test("terminates the orphans' trees and logs what it stopped", async () => {
    const table = createProcessTable(afterCrash);
    const terminator = createTerminator("terminated");
    const { log, lines } = createLog();

    await sweepOrphans({
      workerPid: WORKER_PID,
      ledger,
      listProcesses: table.list,
      terminate: terminator.terminate,
      timeoutMs: 1_000,
      log,
    });

    expect(terminator.terminated).toEqual([601]);
    expect(lines).toEqual([
      {
        message: "Stopped 1 of 1 orphaned worker processes",
        fields: {
          workerPid: WORKER_PID,
          orphans: [{ pid: 601, command: CLAUDE, result: "terminated" }],
          timedOut: false,
        },
      },
    ]);
  });

  test("stops nothing when the process table cannot be read", async () => {
    const table = createProcessTable(afterCrash);
    table.fail(new Error("ps timed out"));
    const terminator = createTerminator("terminated");
    const { log, lines } = createLog();

    await sweepOrphans({
      workerPid: WORKER_PID,
      ledger,
      listProcesses: table.list,
      terminate: terminator.terminate,
      timeoutMs: 1_000,
      log,
    });

    expect(terminator.terminated).toEqual([]);
    expect(lines).toEqual([
      {
        message: "Orphaned worker process sweep failed",
        fields: { workerPid: WORKER_PID, error: "ps timed out" },
      },
    ]);
  });

  test("gives up waiting at its deadline", async () => {
    const table = createProcessTable(afterCrash);
    const terminator = createTerminator("never");
    const { log, lines } = createLog();

    await sweepOrphans({
      workerPid: WORKER_PID,
      ledger,
      listProcesses: table.list,
      terminate: terminator.terminate,
      timeoutMs: 20,
      log,
    });

    expect(terminator.terminated).toEqual([601]);
    expect(lines).toEqual([
      {
        message: "Stopped 0 of 1 orphaned worker processes",
        fields: {
          workerPid: WORKER_PID,
          orphans: [{ pid: 601, command: CLAUDE, result: "pending" }],
          timedOut: true,
        },
      },
    ]);
  });
});

describe("recordWorkerChildren", () => {
  function createWorker(pid: number) {
    return Object.assign(new EventEmitter(), { pid });
  }

  test("sweeps the children recorded before the worker exited", async () => {
    const table = createProcessTable(aliveWorkerTable);
    const terminator = createTerminator("terminated");
    const worker = createWorker(WORKER_PID);
    const children = recordWorkerChildren(worker, {
      platform: "darwin",
      listProcesses: table.list,
      terminate: terminator.terminate,
      intervalMs: 1,
      timeoutMs: 1_000,
    });
    await expect.poll(table.calls).toBeGreaterThan(0);

    worker.emit("exit", null, "SIGABRT");
    table.set([
      { pid: 601, ppid: 1, command: CLAUDE },
      { pid: 602, ppid: 1, command: OPENCODE },
      { pid: 604, ppid: 1, command: "/usr/bin/caffeinate" },
    ]);
    await children.sweep(createLog().log);

    expect(terminator.terminated).toEqual([601, 602]);
  });

  test("does nothing on Windows", async () => {
    const table = createProcessTable(aliveWorkerTable);
    const terminator = createTerminator("terminated");
    const { log, lines } = createLog();
    const children = recordWorkerChildren(createWorker(WORKER_PID), {
      platform: "win32",
      listProcesses: table.list,
      terminate: terminator.terminate,
      intervalMs: 1,
      timeoutMs: 1_000,
    });

    await children.sweep(log);

    expect(table.calls()).toBe(0);
    expect(terminator.terminated).toEqual([]);
    expect(lines).toEqual([]);
  });
});
