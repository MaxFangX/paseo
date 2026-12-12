import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { HeapProfiler } from "node:inspector";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";
import { isPlatform } from "../test-utils/platform.js";
import {
  connectInspectorProfiler,
  resolveDiagnosticsDir,
  startHeapWatch,
  type HeapProfilerSession,
  type HeapReading,
  type HeapWatchDeps,
} from "./heap-watch.js";

const MB = 1024 * 1024;
const LIMIT = 1000 * MB;
const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const heapWatchUrl = new URL("./heap-watch.ts", import.meta.url).href;

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createPaseoHome(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-heap-watch-"));
  roots.push(root);
  return root;
}

function createLogger() {
  const records: Array<Record<string, unknown>> = [];
  const logger = pino(
    { level: "info" },
    {
      write(line: string) {
        records.push(JSON.parse(line) as Record<string, unknown>);
      },
    },
  );
  return { logger, records };
}

const emptyProfile: HeapProfiler.SamplingHeapProfile = {
  head: {
    callFrame: { functionName: "(root)", scriptId: "0", url: "", lineNumber: -1, columnNumber: -1 },
    selfSize: 0,
    children: [],
  },
};

// V8 also writes `samples`, which @types/node leaves out.
interface WrittenProfile extends HeapProfiler.SamplingHeapProfile {
  samples: unknown[];
}

function createProfiler(options: { dumpError?: Error } = {}) {
  const state = { dumps: 0, closed: false };
  const session: HeapProfilerSession = {
    dump: async () => {
      state.dumps += 1;
      if (options.dumpError) throw options.dumpError;
      return emptyProfile;
    },
    close: () => {
      state.closed = true;
    },
  };
  return { session, state };
}

// Hands the watch a heap reading the test sets, and runs its periodic check on demand.
function createDeps(connectProfiler: HeapWatchDeps["connectProfiler"]) {
  const heap: HeapReading = { usedBytes: 0, limitBytes: LIMIT };
  let tick: (() => Promise<void>) | null = null;
  let markScheduled: () => void = () => undefined;
  const scheduled = new Promise<void>((resolve) => {
    markScheduled = resolve;
  });
  const timer = { cancelled: false, intervalMs: 0 };
  const deps: HeapWatchDeps = {
    connectProfiler,
    readHeap: () => ({ ...heap }),
    every: (ms, next) => {
      tick = next;
      timer.intervalMs = ms;
      markScheduled();
      return () => {
        timer.cancelled = true;
      };
    },
  };
  return {
    deps,
    timer,
    scheduled,
    async checkAt(usedMB: number) {
      heap.usedBytes = usedMB * MB;
      await tick!();
    },
  };
}

function warnings(records: Array<Record<string, unknown>>) {
  return records.filter((record) => record.level === 40).map((record) => record.msg);
}

describe("heap watch", () => {
  test("writes one profile per threshold the heap passes and none when it falls back", async () => {
    const paseoHome = await createPaseoHome();
    const profiler = createProfiler();
    const { deps, scheduled, checkAt } = createDeps(async () => profiler.session);
    startHeapWatch({ paseoHome, logger: createLogger().logger }, deps);
    await scheduled;

    await checkAt(300);
    expect(profiler.state.dumps).toBe(0);
    await checkAt(450);
    await checkAt(500);
    expect(profiler.state.dumps).toBe(1);
    await checkAt(300);
    await checkAt(450);
    expect(profiler.state.dumps).toBe(1);
    await checkAt(600);
    expect(profiler.state.dumps).toBe(2);
    // 70% and 85% at once: one profile.
    await checkAt(900);
    await checkAt(950);
    expect(profiler.state.dumps).toBe(3);
    expect(await readdir(resolveDiagnosticsDir(paseoHome))).toHaveLength(3);
  });

  test("names the profile after the time, pid and used heap, and logs it", async () => {
    const paseoHome = await createPaseoHome();
    const profiler = createProfiler();
    const { logger, records } = createLogger();
    const { deps, timer, scheduled, checkAt } = createDeps(async () => profiler.session);
    startHeapWatch({ paseoHome, logger }, deps);
    await scheduled;

    await checkAt(450);

    const dir = resolveDiagnosticsDir(paseoHome);
    const [name] = await readdir(dir);
    const file = path.join(dir, name);
    expect(name).toMatch(
      new RegExp(`^heap-profile\\.\\d{8}T\\d{6}Z\\.${process.pid}\\.450MB\\.heapprofile$`),
    );
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(emptyProfile);
    expect(timer.intervalMs).toBe(5_000);
    expect(records).toEqual([
      expect.objectContaining({
        level: 30,
        module: "heap-watch",
        msg: "heap_profile_written",
        usedMB: 450,
        limitMB: 1000,
        file,
        spaces: expect.arrayContaining([{ name: "old_space", usedMB: expect.any(Number) }]),
      }),
    ]);
  });

  test.skipIf(isPlatform("win32"))("writes the profile into a private directory", async () => {
    const paseoHome = await createPaseoHome();
    const profiler = createProfiler();
    const { deps, scheduled, checkAt } = createDeps(async () => profiler.session);
    startHeapWatch({ paseoHome, logger: createLogger().logger }, deps);
    await scheduled;

    await checkAt(450);

    const dir = resolveDiagnosticsDir(paseoHome);
    const [name] = await readdir(dir);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(dir, name))).mode & 0o777).toBe(0o600);
  });

  test("a profiler that cannot connect turns the watch off with one warning", async () => {
    const { logger, records } = createLogger();
    let scheduled = false;
    const watch = startHeapWatch(
      { paseoHome: await createPaseoHome(), logger },
      {
        connectProfiler: () => Promise.reject(new Error("inspector unavailable")),
        readHeap: () => ({ usedBytes: 0, limitBytes: LIMIT }),
        every: () => {
          scheduled = true;
          return () => undefined;
        },
      },
    );

    await expect.poll(() => records.length).toBe(1);
    watch.dispose();

    expect(warnings(records)).toEqual(["Heap watch is off: cannot sample the heap"]);
    expect(scheduled).toBe(false);
  });

  test("failing writes log once and do not throw", async () => {
    const paseoHome = path.join(await createPaseoHome(), "not-a-directory");
    await writeFile(paseoHome, "");
    const profiler = createProfiler();
    const { logger, records } = createLogger();
    const { deps, scheduled, checkAt } = createDeps(async () => profiler.session);
    startHeapWatch({ paseoHome, logger }, deps);
    await scheduled;

    await checkAt(450);
    await checkAt(600);

    expect(profiler.state.dumps).toBe(2);
    expect(warnings(records)).toEqual(["Heap watch could not write a heap profile"]);
  });

  test("a failing dump logs once and does not throw", async () => {
    const profiler = createProfiler({ dumpError: new Error("session closed") });
    const { logger, records } = createLogger();
    const { deps, scheduled, checkAt } = createDeps(async () => profiler.session);
    startHeapWatch({ paseoHome: await createPaseoHome(), logger }, deps);
    await scheduled;

    await checkAt(450);
    await checkAt(600);

    expect(warnings(records)).toEqual(["Heap watch could not write a heap profile"]);
  });

  test("dispose cancels the timer and closes the session", async () => {
    const profiler = createProfiler();
    const { deps, timer, scheduled } = createDeps(async () => profiler.session);
    const watch = startHeapWatch(
      { paseoHome: await createPaseoHome(), logger: createLogger().logger },
      deps,
    );
    await scheduled;

    watch.dispose();

    expect(timer.cancelled).toBe(true);
    expect(profiler.state.closed).toBe(true);
  });

  test("a session that connects after dispose is closed and never checked", async () => {
    const profiler = createProfiler();
    let connect: (session: HeapProfilerSession) => void = () => undefined;
    const connected = new Promise<HeapProfilerSession>((resolve) => {
      connect = resolve;
    });
    const { deps, timer } = createDeps(() => connected);
    const watch = startHeapWatch(
      { paseoHome: await createPaseoHome(), logger: createLogger().logger },
      deps,
    );

    watch.dispose();
    connect(profiler.session);
    await expect.poll(() => profiler.state.closed).toBe(true);

    expect(timer.intervalMs).toBe(0);
  });
});

describe("heap watch with the real inspector", () => {
  test("writes a profile that names the function holding the heap", async () => {
    const paseoHome = await createPaseoHome();
    const { deps, scheduled, checkAt } = createDeps(connectInspectorProfiler);
    const watch = startHeapWatch({ paseoHome, logger: createLogger().logger }, deps);
    await scheduled;
    let retained: Array<{ id: number; label: string }> = [];
    function retainRecords(): void {
      for (let id = 0; id < 1_000_000; id += 1) retained.push({ id, label: `record-${id}` });
    }

    try {
      retainRecords();
      await checkAt(450);
    } finally {
      watch.dispose();
      retained = [];
    }

    const dir = resolveDiagnosticsDir(paseoHome);
    const [name] = await readdir(dir);
    const profile = JSON.parse(await readFile(path.join(dir, name), "utf8")) as WrittenProfile;
    expect(profile.samples.length).toBeGreaterThan(0);
    expect(largestAllocator(profile.head)).toBe("retainRecords");
  });

  test("does not keep the process alive", async () => {
    const paseoHome = await createPaseoHome();
    const source = `
      import pino from "pino";
      import { startHeapWatch } from ${JSON.stringify(heapWatchUrl)};
      startHeapWatch({ paseoHome: ${JSON.stringify(paseoHome)}, logger: pino({ level: "silent" }) });
    `;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", source],
      { cwd: packageRoot, stdio: ["ignore", "inherit", "inherit"] },
    );

    try {
      const [code] = await once(child, "exit", { signal: AbortSignal.timeout(15_000) });

      expect(code).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }, 20_000);
});

// The function whose own allocations, summed over the profile's tree, are largest.
function largestAllocator(head: HeapProfiler.SamplingHeapProfileNode): string {
  const selfSizes = new Map<string, number>();
  const visit = (node: HeapProfiler.SamplingHeapProfileNode): void => {
    const name = node.callFrame.functionName;
    selfSizes.set(name, (selfSizes.get(name) ?? 0) + node.selfSize);
    node.children.forEach(visit);
  };
  visit(head);
  const [[largest]] = [...selfSizes].sort((a, b) => b[1] - a[1]);
  return largest;
}
