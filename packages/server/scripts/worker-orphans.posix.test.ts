import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { isPlatform } from "../src/test-utils/platform.js";
import { terminateWithTreeKill } from "../src/utils/tree-kill.js";
import {
  createWorkerChildLedger,
  listSystemProcesses,
  sweepOrphans,
  type LifecycleLog,
} from "./worker-orphans.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const supervisorPath = fileURLToPath(new URL("./supervisor.ts", import.meta.url));

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killIfAlive(pid: number): void {
  if (isProcessAlive(pid)) process.kill(pid, "SIGKILL");
}

async function readFirstLine(child: ChildProcess): Promise<string> {
  const lines = createInterface({ input: child.stdout! });
  const [line] = (await once(lines, "line", { signal: AbortSignal.timeout(10_000) })) as [string];
  lines.close();
  return line;
}

async function waitForClose(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  const [code] = (await once(child, "close", { signal: AbortSignal.timeout(timeoutMs) })) as [
    number | null,
  ];
  return code;
}

// Starts a node process that has a detached child and a process it daemonized through a shell
// that has already exited. It prints their pids once both exist.
async function startParent() {
  const source = `
    import { execFileSync, spawn } from "node:child_process";
    const idle = ["-e", "setInterval(() => {}, 1000)"];
    const child = spawn(process.execPath, idle, { detached: true, stdio: "ignore" });
    const daemon = execFileSync("/bin/sh", [
      "-c",
      '"$0" -e "setInterval(() => {}, 1000)" >/dev/null 2>&1 & echo $!',
      process.execPath,
    ]).toString().trim();
    process.stdout.write(JSON.stringify({ child: child.pid, daemon: Number(daemon) }) + "\\n");
    setInterval(() => {}, 1000);
  `;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const pids = JSON.parse(await readFirstLine(parent)) as { child: number; daemon: number };
  return { parent, parentPid: parent.pid!, ...pids };
}

// Starts a node process that starts a terminal worker as the daemon does
// (src/terminal/terminal-worker-launch.ts): through a launcher child that spawns the worker
// detached and prints its pid. The launcher stays up until the test stops it.
async function startTerminalWorkerParent() {
  const launcherSource = `
    const { spawn } = require("node:child_process");
    const idle = ["-e", "setInterval(() => {}, 1000)"];
    const worker = spawn(process.execPath, idle, { detached: true, stdio: "ignore" });
    worker.unref();
    process.stdout.write(worker.pid + "\\n");
    setInterval(() => {}, 1000);
  `;
  const source = `
    import { spawn } from "node:child_process";
    import { once } from "node:events";
    import { createInterface } from "node:readline";
    const launcher = spawn(process.execPath, ["-e", ${JSON.stringify(launcherSource)}], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const [line] = await once(createInterface({ input: launcher.stdout }), "line");
    const pids = { launcher: launcher.pid, terminalWorker: Number(line) };
    process.stdout.write(JSON.stringify(pids) + "\\n");
    setInterval(() => {}, 1000);
  `;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const pids = JSON.parse(await readFirstLine(parent)) as {
    launcher: number;
    terminalWorker: number;
  };
  return { parent, parentPid: parent.pid!, ...pids };
}

describe.skipIf(isPlatform("win32"))("orphan sweep with real processes", () => {
  test("stops the recorded child of a SIGKILLed parent and leaves its earlier daemon", async () => {
    const { parent, parentPid, child, daemon } = await startParent();
    try {
      const ledger = createWorkerChildLedger(parentPid, listSystemProcesses);
      await ledger.refresh();
      expect(ledger.entries().map((entry) => entry.pid)).toEqual([child]);

      const exited = once(parent, "exit");
      parent.kill("SIGKILL");
      await exited;
      ledger.close();

      const lines: Array<{ message: string; fields?: Record<string, unknown> }> = [];
      const log: LifecycleLog = (message, fields) => lines.push({ message, fields });
      await sweepOrphans({
        workerPid: parentPid,
        ledger: ledger.entries(),
        listProcesses: listSystemProcesses,
        terminate: terminateWithTreeKill,
        timeoutMs: 4_000,
        log,
      });

      await expect.poll(() => isProcessAlive(child), { timeout: 5_000 }).toBe(false);
      expect(lines).toEqual([
        {
          message: "Stopped 1 of 1 orphaned worker processes",
          fields: {
            workerPid: parentPid,
            orphans: [{ ...ledger.entries()[0], result: "terminated" }],
            timedOut: false,
          },
        },
      ]);
      expect(isProcessAlive(daemon)).toBe(true);
    } finally {
      killIfAlive(parentPid);
      killIfAlive(child);
      killIfAlive(daemon);
    }
  });

  test("leaves a terminal worker, which its launcher left to init", async () => {
    const { parent, parentPid, launcher, terminalWorker } = await startTerminalWorkerParent();
    try {
      const ledger = createWorkerChildLedger(parentPid, listSystemProcesses);
      await ledger.refresh();
      expect(ledger.entries().map((entry) => entry.pid)).toEqual([launcher]);

      // The launcher exits once the worker listens, and the worker is re-parented to init.
      process.kill(launcher, "SIGTERM");
      await expect.poll(() => isProcessAlive(launcher), { timeout: 5_000 }).toBe(false);
      const exited = once(parent, "exit");
      parent.kill("SIGKILL");
      await exited;
      ledger.close();

      const lines: Array<{ message: string; fields?: Record<string, unknown> }> = [];
      const log: LifecycleLog = (message, fields) => lines.push({ message, fields });
      await sweepOrphans({
        workerPid: parentPid,
        ledger: ledger.entries(),
        listProcesses: listSystemProcesses,
        terminate: terminateWithTreeKill,
        timeoutMs: 4_000,
        log,
      });

      expect(lines.map((line) => line.message)).toEqual([
        "Stopped 0 of 0 orphaned worker processes",
      ]);
      expect(isProcessAlive(terminalWorker)).toBe(true);
    } finally {
      killIfAlive(parentPid);
      killIfAlive(launcher);
      killIfAlive(terminalWorker);
    }
  });

  test("the supervisor stops a crashed worker's recorded child before respawning", async () => {
    const run = await runCrashingWorker({ childSource: "setInterval(() => {}, 1000)" });

    expect(run.code, run.output).toBe(0);
    expect(run.output).toContain("CHILD_ALIVE_AT_RESPAWN=false");
    expect(run.log).toContain('"msg":"Stopped 1 of 1 orphaned worker processes"');
  }, 20_000);

  test("a shutdown requested during the sweep exits once it finishes, without respawning", async () => {
    const run = await runCrashingWorker({
      // Ignoring SIGTERM holds the sweep in its grace period while the shutdown arrives.
      childSource: "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
      onCrashed: (supervisor) => supervisor.kill("SIGTERM"),
    });

    expect(run.code, run.output).toBe(0);
    expect(run.log.match(/"msg":"Spawning worker"/g)).toHaveLength(1);
    expect(run.log).toContain('"msg":"Stopped 1 of 1 orphaned worker processes"');
    expect(run.log).toContain('"result":"killed"');
    expect(run.childAlive).toBe(false);
  }, 20_000);
});

// Runs a supervisor whose first worker starts `childSource` as a detached child and crashes once
// the supervisor has recorded it. A second worker reports whether that child is alive and stops.
async function runCrashingWorker(options: {
  childSource: string;
  onCrashed?: (supervisor: ChildProcess) => void;
}) {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-orphan-sweep-"));
  const workerPath = path.join(home, "worker.mjs");
  const runnerPath = path.join(home, "runner.mjs");
  const childPidPath = path.join(home, "child.pid");
  const logPath = path.join(home, "daemon.log");
  await writeFile(
    workerPath,
    `
    import { spawn } from "node:child_process";
    import { existsSync, readFileSync, writeFileSync } from "node:fs";

    process.on("message", (message) => {
      if (message?.type === "paseo:graceful-shutdown") process.exit(0);
    });
    process.send({ type: "paseo:ready", listen: "fixture", serverId: "srv_fixture" });
    setInterval(() => {}, 1000);

    const childPidPath = ${JSON.stringify(childPidPath)};
    if (!existsSync(childPidPath)) {
      const childArgs = ["-e", ${JSON.stringify(options.childSource)}];
      const child = spawn(process.execPath, childArgs, { detached: true, stdio: "ignore" });
      writeFileSync(childPidPath, String(child.pid));
      // Outlive one ledger poll (every 5 s) so the supervisor records the child, then crash.
      setTimeout(() => process.kill(process.pid, "SIGKILL"), 6_500);
    } else {
      let alive = true;
      try {
        process.kill(Number(readFileSync(childPidPath, "utf8")), 0);
      } catch {
        alive = false;
      }
      process.stdout.write("CHILD_ALIVE_AT_RESPAWN=" + alive + "\\n");
      process.send({ type: "paseo:shutdown", reason: "orphan_sweep_probe" });
    }
  `,
  );
  await writeFile(
    runnerPath,
    `
    import { runSupervisor } from ${JSON.stringify(pathToFileURL(supervisorPath).href)};
    runSupervisor({
      name: "OrphanSweepTest", startupMessage: "starting", restartOnCrash: true,
      resolveWorkerEntry: () => ${JSON.stringify(workerPath)}, workerArgs: [], workerExecArgv: [],
      logFile: { path: ${JSON.stringify(logPath)}, rotate: { maxSize: "1m", maxFiles: 1 } },
    });
  `,
  );

  const supervisor = spawn(process.execPath, ["--import", "tsx", runnerPath], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  supervisor.stdout.on("data", (chunk) => {
    output += chunk;
  });
  supervisor.stderr.on("data", (chunk) => {
    output += chunk;
    if (String(chunk).includes("Worker crashed")) options.onCrashed?.(supervisor);
  });
  const readChildPid = async () => Number(await readFile(childPidPath, "utf8").catch(() => "0"));
  try {
    const code = await waitForClose(supervisor, 15_000);
    const childAlive = isProcessAlive(await readChildPid());
    return { code, output, log: await readFile(logPath, "utf8"), childAlive };
  } finally {
    killIfAlive(supervisor.pid!);
    const childPid = await readChildPid();
    if (childPid > 0) killIfAlive(childPid);
    await rm(home, { recursive: true, force: true });
  }
}
