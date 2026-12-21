// PATCH(claude-version-read): fork-only test.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { readBoundedClaudeCodeVersion } from "./version-read.js";

const TIMEOUT_MS = 500;

/** A fake `claude` that prints its version, or hangs while `hang` exists beside it. */
function fakeClaude(dir: string, version: string): string {
  return `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
if (fs.existsSync(path.join(${JSON.stringify(dir)}, "hang"))) {
  fs.writeFileSync(path.join(${JSON.stringify(dir)}, "pid"), String(process.pid));
  setInterval(() => {}, 1000);
} else {
  console.log(${JSON.stringify(`${version} (Claude Code)`)});
}
`;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (isAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe.skipIf(process.platform === "win32")("readBoundedClaudeCodeVersion", () => {
  let dir: string;
  let binary: string;
  const read = () =>
    readBoundedClaudeCodeVersion(
      { command: { mode: "replace", argv: [binary] } },
      undefined,
      TIMEOUT_MS,
    );

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-version-read-"));
    binary = path.join(dir, "claude");
    await fs.writeFile(binary, fakeClaude(dir, "2.1.300"), { mode: 0o755 });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("a read that never exits is killed and answers with the binary's last version", async () => {
    await expect(read()).resolves.toBe("2.1.300");
    await fs.writeFile(path.join(dir, "hang"), "");

    await expect(read()).resolves.toBe("2.1.300");

    const pid = Number(await fs.readFile(path.join(dir, "pid"), "utf8"));
    await waitForExit(pid);
    expect(isAlive(pid)).toBe(false);
  });

  test("a changed binary does not answer with the old binary's version", async () => {
    await expect(read()).resolves.toBe("2.1.300");
    await fs.writeFile(binary, fakeClaude(dir, "2.1.3010"), { mode: 0o755 });
    await fs.writeFile(path.join(dir, "hang"), "");

    await expect(read()).rejects.toThrow(`did not finish within ${TIMEOUT_MS}ms`);
  });
});
