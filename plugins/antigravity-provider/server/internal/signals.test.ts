// PATCH(antigravity-kill-eperm): fork-only.
// The helpers are async, and awaiting one would let Node reap the child under test.
// eslint-disable-next-line no-restricted-imports
import { execFileSync } from "node:child_process";
import { spawnProcess } from "@getpaseo/plugin/server";
import { expect, it } from "vitest";

import { signalProcess } from "./signals.js";

function processState(pid: number): string {
  return execFileSync("ps", ["-o", "stat=", "-p", String(pid)])
    .toString()
    .trim();
}

it.skipIf(process.platform === "win32")(
  "signals a group whose leader has exited and is not reaped",
  () => {
    const child = spawnProcess("/bin/sh", ["-c", "exit 0"], { detached: true, stdio: "ignore" });
    const pid = child.pid;
    if (!pid) throw new Error("spawn gave no pid");

    // Node reaps a child from its event loop, so a synchronous wait leaves it a zombie.
    const deadline = Date.now() + 5000;
    while (!processState(pid).startsWith("Z")) {
      if (Date.now() > deadline) throw new Error("child did not exit");
    }

    expect(() =>
      signalProcess({ platform: process.platform, pid, signal: "SIGKILL" }),
    ).not.toThrow();
  },
);
