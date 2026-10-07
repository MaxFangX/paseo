// PATCH(agent-move): fork-only module.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";

import { moveClaudeTranscript } from "./move-transcript.js";
import { claudeProjectDir } from "./project-dir.js";

/** A config dir with a session transcript in `fromCwd`'s project directory. */
async function transcriptIn(fromCwd: string, options: { subagents?: boolean } = {}) {
  const configDir = mkdtempSync(path.join(tmpdir(), "claude-move-config-"));
  onTestFinished(() => rmSync(configDir, { recursive: true, force: true }));
  const fromDir = await claudeProjectDir(fromCwd, { configDir });
  mkdirSync(fromDir, { recursive: true });
  writeFileSync(path.join(fromDir, "session-1.jsonl"), "transcript\n");
  if (options.subagents) {
    mkdirSync(path.join(fromDir, "session-1", "subagents"), { recursive: true });
    writeFileSync(path.join(fromDir, "session-1", "subagents", "agent-a.jsonl"), "subagent\n");
  }
  return { configDir, fromDir };
}

test("moves a transcript and its subagents' into the new cwd's project directory", async () => {
  const { configDir, fromDir } = await transcriptIn("/tmp/move-source", { subagents: true });

  await moveClaudeTranscript("session-1", { fromDir, toCwd: "/tmp/move-target", configDir });

  const toDir = await claudeProjectDir("/tmp/move-target", { configDir });
  expect(readFileSync(path.join(toDir, "session-1.jsonl"), "utf8")).toBe("transcript\n");
  expect(readFileSync(path.join(toDir, "session-1", "subagents", "agent-a.jsonl"), "utf8")).toBe(
    "subagent\n",
  );
  expect(existsSync(path.join(fromDir, "session-1.jsonl"))).toBe(false);
  expect(existsSync(path.join(fromDir, "session-1"))).toBe(false);
});

test("moves a transcript that has no subagents", async () => {
  const { configDir, fromDir } = await transcriptIn("/tmp/move-source");

  await moveClaudeTranscript("session-1", { fromDir, toCwd: "/tmp/move-target", configDir });

  const toDir = await claudeProjectDir("/tmp/move-target", { configDir });
  expect(existsSync(path.join(toDir, "session-1.jsonl"))).toBe(true);
});

test("leaves a transcript already in the new cwd's directory where it is", async () => {
  const { configDir, fromDir } = await transcriptIn("/tmp/move-source");

  await moveClaudeTranscript("session-1", { fromDir, toCwd: "/tmp/move-source", configDir });

  expect(existsSync(path.join(fromDir, "session-1.jsonl"))).toBe(true);
});

test("fails when the session left no transcript", async () => {
  const { configDir, fromDir } = await transcriptIn("/tmp/move-source");

  await expect(
    moveClaudeTranscript("session-2", { fromDir, toCwd: "/tmp/move-target", configDir }),
  ).rejects.toThrow("Claude session session-2 left no transcript");
});
