import { readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { HEAP_PROFILE_FILE_PATTERN, resolveDiagnosticsDir } from "../src/server/heap-watch.js";
import { ensurePrivateDirectory } from "../src/server/private-files.js";

// PATCH(heap-diagnostics): when the worker ran out of heap, nothing recorded why. These node
// options make a fatal error in the worker leave a report in the diagnostics directory, next to
// the heap profiles the worker writes as its heap grows (see heap-watch.ts). They go in the
// worker's argv, never NODE_OPTIONS, which every agent process the worker spawns would inherit.
// The worker's environment can hold tokens, so reports leave it out; they still carry paths and
// command lines, and profiles name the worker's code, so the directory is private.

// Node names its reports report.<date>.<time>.<pid>.<tid>.<seq>.json.
const RETENTION = [
  { pattern: /^report\..+\.json$/, keep: 5 },
  { pattern: HEAP_PROFILE_FILE_PATTERN, keep: 10 },
];

export type LifecycleLog = (message: string, fields?: Record<string, unknown>) => void;

export interface WorkerDiagnostics {
  dir: string;
  /** Node options; on a node command line they precede the script. */
  nodeArgs: string[];
  /** Creates the directory and deletes all but the newest reports and heap profiles. Never throws. */
  prepare(log: LifecycleLog): void;
  /** Points the crash log at the directory. */
  logCrash(log: LifecycleLog): void;
}

export function createWorkerDiagnostics(paseoHome: string): WorkerDiagnostics {
  const dir = resolveDiagnosticsDir(paseoHome);
  return {
    dir,
    nodeArgs: ["--report-on-fatalerror", "--report-exclude-env", `--report-directory=${dir}`],
    prepare: (log) => prepareDiagnosticsDir(dir, log),
    logCrash: (log) => {
      log("The crashed worker's report and heap profiles, if any, are in diagnosticsDir", {
        diagnosticsDir: dir,
      });
    },
  };
}

function prepareDiagnosticsDir(dir: string, log: LifecycleLog): void {
  try {
    ensurePrivateDirectory(dir);
    const names = readdirSync(dir);
    for (const { pattern, keep } of RETENTION) {
      const files = names
        .filter((name) => pattern.test(name))
        .map((name) => ({ name, mtimeMs: statSync(path.join(dir, name)).mtimeMs }));
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const { name } of files.slice(keep)) {
        rmSync(path.join(dir, name), { force: true });
      }
    }
  } catch (error) {
    log("Could not prepare the worker diagnostics directory", {
      diagnosticsDir: dir,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
