// PATCH(claude-version-read): fork-only module.
//
// Every Claude catalogue refresh starts with `claude --version`, and an agent create waits on a
// refresh in flight. Under heavy load that read has hung until the refresh deadline, and creates
// failed with "Timed out refreshing Claude after 120000ms; pending: version". This read has its
// own deadline: past it, SIGKILL ends the read's processes, and the version is the one last read
// from the same binary, known by its real path, mtime and size.
import type { ChildProcess } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { terminateProcess } from "@getpaseo/plugin/server";
import { spawnProcess } from "../../../../utils/spawn.js";
import {
  checkProviderLaunchAvailable,
  createProviderEnvSpec,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
} from "../../provider-launch-config.js";
import { parseClaudeCodeVersion } from "./model-manifest.js";

const VERSION_READ_TIMEOUT_MS = 5_000;

/** The last version each binary reported, by `binaryIdentity`. */
const versionsByBinary = new Map<string, string>();

type VersionRead = { status: "exited"; text: string } | { status: "timed_out" };

export async function readBoundedClaudeCodeVersion(
  runtimeSettings: ProviderRuntimeSettings | undefined,
  signal?: AbortSignal,
  timeoutMs = VERSION_READ_TIMEOUT_MS,
): Promise<string> {
  const launch = await resolveProviderLaunch({
    commandConfig: runtimeSettings?.command,
    defaultBinary: "claude",
  });
  const availability = await checkProviderLaunchAvailable(launch);
  if (!availability.available) {
    throw new Error("Claude binary not found while resolving Claude Code version");
  }
  const executable = availability.resolvedPath ?? launch.command;
  const binary = await binaryIdentity(executable, launch.args);
  const read = await readVersion({
    executable,
    args: [...launch.args, "--version"],
    runtimeSettings,
    signal,
    timeoutMs,
  });

  if (read.status === "timed_out") {
    const cached = binary ? versionsByBinary.get(binary) : undefined;
    if (cached) return cached;
    throw new Error(`Claude Code --version did not finish within ${timeoutMs}ms`);
  }
  // A wrapper command may print its own version; only Claude Code's banner counts.
  const banner = /\d+\.\d+\.\d+\s+\(Claude Code\)/i.test(read.text);
  const version = banner ? parseClaudeCodeVersion(read.text)?.join(".") : undefined;
  if (!version) {
    throw new Error("Unable to parse Claude Code version from --version output");
  }
  if (binary) versionsByBinary.set(binary, version);
  return version;
}

/** The real path, mtime and size of the executable, plus the arguments a wrapper runs it with. */
async function binaryIdentity(executable: string, args: readonly string[]): Promise<string | null> {
  try {
    const resolved = await realpath(executable);
    const { mtimeMs, size } = await stat(resolved);
    return JSON.stringify([resolved, mtimeMs, size, args]);
  } catch {
    return null;
  }
}

/** Runs `--version`; `text` holds stdout and stderr, as a wrapper may print the banner on either. */
function readVersion(input: {
  executable: string;
  args: string[];
  runtimeSettings: ProviderRuntimeSettings | undefined;
  signal: AbortSignal | undefined;
  timeoutMs: number;
}): Promise<VersionRead> {
  const { signal } = input;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Its own process group, so a kill also ends a descendant holding the pipes open.
    const child = spawnProcess(input.executable, input.args, {
      ...createProviderEnvSpec({ runtimeSettings: input.runtimeSettings }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      finish();
    };
    const timer = setTimeout(() => {
      killRead(child);
      settle(() => resolve({ status: "timed_out" }));
    }, input.timeoutMs);
    const onAbort = () => {
      killRead(child);
      settle(() => reject(signal?.reason));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", (error) => settle(() => reject(error)));
    child.once("close", (code, exitSignal) =>
      settle(() => {
        if (code === 0) {
          resolve({ status: "exited", text: `${stdout}\n${stderr}` });
          return;
        }
        const status = exitSignal ?? `exit code ${code}`;
        reject(new Error(`Claude Code --version failed (${status}): ${stderr.trim()}`));
      }),
    );
  });
}

function killRead(child: ChildProcess): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // The group is gone; the launcher may still need a direct kill.
    }
  }
  void terminateProcess(child, "SIGKILL").catch(() => undefined);
}
