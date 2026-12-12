import { writeFile } from "node:fs/promises";
import type { HeapProfiler } from "node:inspector";
import path from "node:path";
import v8 from "node:v8";
import type { Logger } from "pino";
import { ensurePrivateDirectory, PRIVATE_FILE_MODE } from "./private-files.js";

// PATCH(heap-diagnostics): when the worker ran out of heap, nothing recorded why. While the worker
// runs, V8 samples its allocations, keeping only objects still alive. The first time the heap
// passes each threshold, the worker writes that sampled profile to the diagnostics directory. A
// .heapprofile opens in Chrome DevTools and VS Code and names the functions that allocated what
// fills the heap. Sampling costs little; a full heap snapshot near the limit would freeze the
// worker for minutes and write many GB.

// V8's default for --heap-prof: one sample per 512 KiB allocated, on average.
const SAMPLING_INTERVAL_BYTES = 512 * 1024;
const CHECK_INTERVAL_MS = 5_000;
// Fractions of the heap limit, ascending.
const THRESHOLDS = [0.4, 0.55, 0.7, 0.85];
const MB = 1024 * 1024;

export const HEAP_PROFILE_FILE_PATTERN = /^heap-profile\..+\.heapprofile$/;

/** Where the worker's fatal-error reports and heap profiles go. */
export function resolveDiagnosticsDir(paseoHome: string): string {
  return path.join(paseoHome, "diagnostics");
}

export interface HeapReading {
  usedBytes: number;
  limitBytes: number;
}

export interface HeapProfilerSession {
  dump(): Promise<HeapProfiler.SamplingHeapProfile>;
  close(): void;
}

export interface HeapWatchDeps {
  connectProfiler(): Promise<HeapProfilerSession>;
  readHeap(): HeapReading;
  /** Calls `tick` every `ms` without keeping the process alive. Returns a cancel function. */
  every(ms: number, tick: () => Promise<void>): () => void;
}

export interface HeapWatchOptions {
  paseoHome: string;
  logger: Logger;
}

export interface HeapWatch {
  dispose(): void;
}

const systemDeps: HeapWatchDeps = {
  connectProfiler: connectInspectorProfiler,
  readHeap: () => {
    const stats = v8.getHeapStatistics();
    return { usedBytes: stats.used_heap_size, limitBytes: stats.heap_size_limit };
  },
  every: (ms, tick) => {
    const timer = setInterval(() => void tick(), ms);
    timer.unref();
    return () => clearInterval(timer);
  },
};

/** Never throws; a failure is logged once. */
export function startHeapWatch(
  options: HeapWatchOptions,
  deps: HeapWatchDeps = systemDeps,
): HeapWatch {
  const logger = options.logger.child({ module: "heap-watch" });
  const dir = resolveDiagnosticsDir(options.paseoHome);
  let session: HeapProfilerSession | null = null;
  let cancel: (() => void) | null = null;
  let disposed = false;
  let thresholdsPassed = 0;
  let writing = false;
  let failureLogged = false;

  function logFailureOnce(error: unknown, message: string): void {
    if (failureLogged) {
      return;
    }
    failureLogged = true;
    logger.warn({ err: error }, message);
  }

  async function start(): Promise<void> {
    try {
      const connected = await deps.connectProfiler();
      if (disposed) {
        connected.close();
        return;
      }
      session = connected;
      cancel = deps.every(CHECK_INTERVAL_MS, () => check(connected));
    } catch (error) {
      logFailureOnce(error, "Heap watch is off: cannot sample the heap");
    }
  }

  async function check(profiler: HeapProfilerSession): Promise<void> {
    if (writing) {
      return;
    }
    writing = true;
    try {
      const heap = deps.readHeap();
      const passed = THRESHOLDS.filter((fraction) => heap.usedBytes >= fraction * heap.limitBytes);
      // Thresholds are not re-armed when the heap falls back.
      if (passed.length > thresholdsPassed) {
        thresholdsPassed = passed.length;
        await writeProfile(profiler, heap);
      }
    } catch (error) {
      logFailureOnce(error, "Heap watch could not write a heap profile");
    } finally {
      writing = false;
    }
  }

  async function writeProfile(profiler: HeapProfilerSession, heap: HeapReading): Promise<void> {
    const profile = await profiler.dump();
    const usedMB = Math.round(heap.usedBytes / MB);
    const timestamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
    const file = path.join(dir, `heap-profile.${timestamp}.${process.pid}.${usedMB}MB.heapprofile`);
    ensurePrivateDirectory(dir);
    await writeFile(file, JSON.stringify(profile), { mode: PRIVATE_FILE_MODE });
    const spaces = v8.getHeapSpaceStatistics().map((space) => ({
      name: space.space_name,
      usedMB: Math.round(space.space_used_size / MB),
    }));
    logger.info(
      { usedMB, limitMB: Math.round(heap.limitBytes / MB), file, spaces },
      "heap_profile_written",
    );
  }

  void start();
  return {
    dispose() {
      disposed = true;
      cancel?.();
      session?.close();
    },
  };
}

// Imported on use: a runtime built without the inspector throws when the module loads.
export async function connectInspectorProfiler(): Promise<HeapProfilerSession> {
  const { Session } = await import("node:inspector/promises");
  const session = new Session();
  session.connect();
  try {
    await session.post("HeapProfiler.startSampling", {
      samplingInterval: SAMPLING_INTERVAL_BYTES,
    });
  } catch (error) {
    session.disconnect();
    throw error;
  }
  return {
    dump: async () => (await session.post("HeapProfiler.getSamplingProfile")).profile,
    close: () => session.disconnect(),
  };
}
