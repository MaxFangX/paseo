// PATCH(fork-local-signing): fork-only tests for the packaged smoke's macOS
// signing checks on a bundle signed without an Apple Team ID.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

interface SpawnResult {
  status: number;
  stdout: string;
  stderr: string;
}

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const smoke = createRequire(import.meta.url)(join(packageRoot, "e2e", "packaged-app-smoke.js")) as {
  assertDarwinSigningAndLibraryValidation: (
    appPath: string,
    deps: {
      platform: NodeJS.Platform;
      arch: string;
      log: (message: string) => void;
      spawnSync: (command: string, args: string[]) => SpawnResult;
    },
  ) => void;
};

const DISABLE_LIBRARY_VALIDATION = "com.apple.security.cs.disable-library-validation";

function upstreamKeys(file: string): string[] {
  const xml = readFileSync(join(packageRoot, "build", file), "utf8");
  return [...xml.matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map((match) => match[1]!);
}

let root: string;
let appPath: string;

function helperBundle(suffix: string): string {
  return join(appPath, "Contents", "Frameworks", `Paseo Helper${suffix}.app`);
}

function helperExecutable(suffix: string): string {
  return join(helperBundle(suffix), "Contents", "MacOS", `Paseo Helper${suffix}`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "paseo-fork-signing-test-"));
  appPath = join(root, "Paseo.app");
  for (const suffix of ["", " (Plugin)"]) {
    mkdirSync(dirname(helperExecutable(suffix)), { recursive: true });
    writeFileSync(helperExecutable(suffix), "#!/bin/sh\n");
    chmodSync(helperExecutable(suffix), 0o755);
  }
  const addon = join(
    appPath,
    "Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/pty.node",
  );
  mkdirSync(dirname(addon), { recursive: true });
  writeFileSync(addon, "fake-mach-o");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// Runs the smoke's signing checks against a fake codesign that reports the
// given Team ID and adds extraKeys to every bundle's upstream entitlements.
function checkSigning(teamIdentifier: string, extraKeys: string[]) {
  const inherit = upstreamKeys("entitlements.mac.inherit.plist");
  const entitlements = new Map([
    [appPath, upstreamKeys("entitlements.mac.plist")],
    [helperBundle(""), inherit],
    [helperBundle(" (GPU)"), inherit],
    [helperBundle(" (Renderer)"), inherit],
    [helperBundle(" (Plugin)"), upstreamKeys("entitlements.mac.plugin.plist")],
  ]);
  const commands: string[] = [];
  const logs: string[] = [];
  const spawnSync = (command: string, args: string[]): SpawnResult => {
    commands.push(command);
    const ok = (stdout = "", stderr = "") => ({ status: 0, stdout, stderr });
    if (command === "codesign" && args[1] === "-v") {
      return ok("", `flags=0x10000(runtime)\nTeamIdentifier=${teamIdentifier}\n`);
    }
    if (command === "codesign" && args[1] === "--entitlements") {
      const keys = new Set([...(entitlements.get(args[3]!) ?? []), ...extraKeys]);
      return ok([...keys].map((key) => `<key>${key}</key><true/>`).join("\n"));
    }
    if (command === "codesign" || command === "csrutil") {
      return ok("System Integrity Protection status: enabled.\n");
    }
    if (command === helperExecutable(" (Plugin)")) {
      return ok("fork,open,process,resize\n");
    }
    if (command === helperExecutable("")) {
      return { status: 1, stdout: "", stderr: "different Team IDs" };
    }
    return { status: 1, stdout: "", stderr: `Unexpected command: ${command}` };
  };
  smoke.assertDarwinSigningAndLibraryValidation(appPath, {
    platform: "darwin",
    arch: "arm64",
    log: (message) => logs.push(message),
    spawnSync,
  });
  return { commands, logs };
}

describe("packaged smoke on a bundle signed without a Team ID", () => {
  it("expects library validation off on every bundle and skips the generic Helper check", () => {
    const { commands, logs } = checkSigning("not set", [DISABLE_LIBRARY_VALIDATION]);
    expect(logs.some((line) => line.includes("library validation is off"))).toBe(true);
    expect(commands).toContain(helperExecutable(" (Plugin)"));
    expect(commands).not.toContain(helperExecutable(""));
  });

  it("rejects upstream's entitlements, which leave library validation on", () => {
    expect(() => checkSigning("not set", [])).toThrow(
      /Unexpected macOS entitlements on Paseo\.app/,
    );
  });

  it("keeps upstream's checks when the signature has a Team ID", () => {
    const { commands } = checkSigning("ABCDE12345", []);
    expect(commands).toContain(helperExecutable(""));
  });
});
