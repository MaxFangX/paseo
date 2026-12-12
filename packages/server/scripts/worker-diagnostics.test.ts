import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { isPlatform } from "../src/test-utils/platform.js";
import { createWorkerDiagnostics, type LifecycleLog } from "./worker-diagnostics.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const supervisorUrl = new URL("./supervisor.ts", import.meta.url).href;
const diagnosticsUrl = new URL("./worker-diagnostics.ts", import.meta.url).href;
const entrypointPath = fileURLToPath(new URL("./supervisor-entrypoint.ts", import.meta.url));

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-worker-diagnostics-"));
  roots.push(root);
  return root;
}

function createLog() {
  const lines: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  const log: LifecycleLog = (message, fields) => {
    lines.push({ message, fields });
  };
  return { log, lines };
}

// Writes files whose modification times increase in the order given.
function writeFilesOldestFirst(dir: string, names: string[]): void {
  const start = Date.now() / 1000 - names.length * 60;
  names.forEach((name, index) => {
    const file = path.join(dir, name);
    writeFileSync(file, "");
    utimesSync(file, start + index * 60, start + index * 60);
  });
}

function profileName(index: number): string {
  return `heap-profile.20261208T10${String(index).padStart(4, "0")}Z.4242.${index}MB.heapprofile`;
}

function reportName(index: number): string {
  return `report.20261208.10000${index}.4242.0.00${index}.json`;
}

function readIfWritten(file: string): Promise<string | null> {
  return readFile(file, "utf8").catch(() => null);
}

async function readChildReport(child: ChildProcess): Promise<unknown> {
  let stdout = "";
  child.stdout!.on("data", (chunk) => {
    stdout += chunk;
  });
  const [code] = await once(child, "close", { signal: AbortSignal.timeout(10_000) });
  expect(code).toBe(0);
  return JSON.parse(stdout);
}

describe("worker diagnostics", () => {
  test("points node's fatal-error report at PASEO_HOME/diagnostics", () => {
    const paseoHome = path.join(path.sep, "home", "max", ".paseo");
    const dir = path.join(paseoHome, "diagnostics");

    const diagnostics = createWorkerDiagnostics(paseoHome);

    expect(diagnostics.dir).toBe(dir);
    expect(diagnostics.nodeArgs).toEqual([
      "--report-on-fatalerror",
      "--report-exclude-env",
      `--report-directory=${dir}`,
    ]);
  });

  test.skipIf(isPlatform("win32"))("creates a private directory", async () => {
    const diagnostics = createWorkerDiagnostics(await createRoot());

    diagnostics.prepare(createLog().log);

    expect(statSync(diagnostics.dir).mode & 0o777).toBe(0o700);
  });

  test("keeps the ten newest heap profiles and the five newest reports", async () => {
    const diagnostics = createWorkerDiagnostics(await createRoot());
    mkdirSync(diagnostics.dir);
    const profiles = Array.from({ length: 12 }, (_, index) => profileName(index + 1));
    const reports = [1, 2, 3, 4, 5, 6, 7].map(reportName);
    writeFilesOldestFirst(diagnostics.dir, [...profiles, ...reports, "notes.txt"]);
    const { log, lines } = createLog();

    diagnostics.prepare(log);

    expect(readdirSync(diagnostics.dir).sort()).toEqual(
      [...profiles.slice(2), ...reports.slice(2), "notes.txt"].sort(),
    );
    expect(lines).toEqual([]);
  });

  test("logs instead of throwing when the directory cannot be created", async () => {
    const paseoHome = path.join(await createRoot(), "not-a-directory");
    writeFileSync(paseoHome, "");
    const diagnostics = createWorkerDiagnostics(paseoHome);
    const { log, lines } = createLog();

    diagnostics.prepare(log);

    expect(lines).toEqual([
      {
        message: "Could not prepare the worker diagnostics directory",
        fields: { diagnosticsDir: diagnostics.dir, error: expect.stringContaining("ENOTDIR") },
      },
    ]);
  });
});

describe("worker diagnostics node options", () => {
  const reportSource = `process.stdout.write(JSON.stringify({
    execArgv: process.execArgv,
    args: process.argv.slice(2),
    reportDirectory: process.report.directory,
  }));`;

  test("reach a worker started with fork() through execArgv", async () => {
    const root = await createRoot();
    const diagnostics = createWorkerDiagnostics(root);
    const script = path.join(root, "report.mjs");
    await writeFile(script, reportSource);

    const child = fork(script, ["--worker-arg"], {
      execArgv: diagnostics.nodeArgs,
      stdio: ["ignore", "pipe", "inherit", "ipc"],
    });

    expect(await readChildReport(child)).toEqual({
      execArgv: diagnostics.nodeArgs,
      args: ["--worker-arg"],
      reportDirectory: diagnostics.dir,
    });
  });

  // The packaged app spawns the worker as `<node> <runner> node-script <entry> ...`.
  test("reach a worker spawned with a runner script when placed before it", async () => {
    const root = await createRoot();
    const diagnostics = createWorkerDiagnostics(root);
    const runner = path.join(root, "runner.mjs");
    await writeFile(runner, reportSource);

    const child = spawn(
      process.execPath,
      [...diagnostics.nodeArgs, runner, "node-script", "/app/daemon-worker.js"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );

    expect(await readChildReport(child)).toEqual({
      execArgv: diagnostics.nodeArgs,
      args: ["node-script", "/app/daemon-worker.js"],
      reportDirectory: diagnostics.dir,
    });
  });

  test("reach the daemon worker started by the supervisor entrypoint", async () => {
    const root = await createRoot();
    const paseoHome = path.join(root, "home");
    const reportPath = path.join(root, "worker.json");
    const preloadPath = path.join(root, "report-worker.mjs");
    await writeFile(
      preloadPath,
      `
      import { existsSync, writeFileSync } from "node:fs";
      if (/daemon-worker\\.(ts|js)$/.test(process.argv[1] ?? "")) {
        writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({
          execArgv: process.execArgv,
          diagnosticsDirExists: existsSync(${JSON.stringify(path.join(paseoHome, "diagnostics"))}),
        }));
        process.exit(0);
      }
    `,
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
    );
    const supervisor = spawn(process.execPath, ["--import", "tsx", entrypointPath], {
      cwd: repoRoot,
      env: {
        ...env,
        HOME: root,
        PASEO_HOME: paseoHome,
        NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    supervisor.stdout.on("data", (chunk) => {
      output += chunk;
    });
    supervisor.stderr.on("data", (chunk) => {
      output += chunk;
    });
    try {
      await expect
        .poll(() => readIfWritten(reportPath), {
          timeout: 20_000,
          message: output,
        })
        .not.toBeNull();
      const report = JSON.parse(await readFile(reportPath, "utf8")) as {
        execArgv: string[];
        diagnosticsDirExists: boolean;
      };

      const { nodeArgs } = createWorkerDiagnostics(paseoHome);
      expect(report.execArgv.slice(-nodeArgs.length)).toEqual(nodeArgs);
      expect(report.diagnosticsDirExists).toBe(true);
    } finally {
      if (supervisor.exitCode === null) {
        const closed = once(supervisor, "close");
        supervisor.kill("SIGKILL");
        await closed;
      }
    }
  }, 30_000);
});

// POSIX-only: the worker crashes by SIGKILL, which Windows reports as an exit code.
test.skipIf(isPlatform("win32"))(
  "after a crash, the supervisor names the diagnostics directory and prunes it before respawning",
  async () => {
    const root = await createRoot();
    const diagnostics = createWorkerDiagnostics(root);
    mkdirSync(diagnostics.dir);
    const profiles = Array.from({ length: 11 }, (_, index) => profileName(index + 1));
    writeFilesOldestFirst(diagnostics.dir, profiles.slice(0, 10));
    const workerPath = path.join(root, "worker.mjs");
    const runnerPath = path.join(root, "runner.mjs");
    const logPath = path.join(root, "daemon.log");
    await writeFile(
      workerPath,
      `
      import { existsSync, readdirSync, writeFileSync } from "node:fs";

      const dir = ${JSON.stringify(diagnostics.dir)};
      const marker = ${JSON.stringify(path.join(root, "crashed"))};
      process.on("message", (message) => {
        if (message?.type === "paseo:graceful-shutdown") process.exit(0);
      });
      setInterval(() => {}, 1000);
      const ready = { type: "paseo:ready", listen: "fixture", serverId: "srv_fixture" };
      if (existsSync(marker)) {
        process.stdout.write("DIAGNOSTICS_AT_RESPAWN=" + JSON.stringify(readdirSync(dir).sort()) + "\\n");
        process.send(ready);
        process.send({ type: "paseo:shutdown", reason: "diagnostics_probe" });
      } else {
        // Stand in for a heap profile the worker writes, then crash once ready is delivered.
        writeFileSync(marker, "");
        writeFileSync(${JSON.stringify(path.join(diagnostics.dir, profiles[10]))}, "");
        process.send(ready, () => process.kill(process.pid, "SIGKILL"));
      }
    `,
    );
    await writeFile(
      runnerPath,
      `
      import { runSupervisor } from ${JSON.stringify(supervisorUrl)};
      import { createWorkerDiagnostics } from ${JSON.stringify(diagnosticsUrl)};
      runSupervisor({
        name: "DiagnosticsTest", startupMessage: "starting", restartOnCrash: true,
        resolveWorkerEntry: () => ${JSON.stringify(workerPath)}, workerArgs: [], workerExecArgv: [],
        logFile: { path: ${JSON.stringify(logPath)}, rotate: { maxSize: "1m", maxFiles: 1 } },
        workerDiagnostics: createWorkerDiagnostics(${JSON.stringify(root)}),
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
    });
    try {
      const [code] = await once(supervisor, "close", { signal: AbortSignal.timeout(15_000) });
      const log = await readFile(logPath, "utf8");

      expect(code, output).toBe(0);
      expect(output).toContain(
        `DIAGNOSTICS_AT_RESPAWN=${JSON.stringify(profiles.slice(1).sort())}`,
      );
      expect(log).toContain(`"diagnosticsDir":${JSON.stringify(diagnostics.dir)}`);
    } finally {
      if (supervisor.exitCode === null) supervisor.kill("SIGKILL");
    }
  },
  20_000,
);
