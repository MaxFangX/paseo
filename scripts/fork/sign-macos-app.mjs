#!/usr/bin/env node
//
// Fork-only (maxfangx): sign a packaged Paseo.app with the given identity
// through upstream's signer (packages/desktop/scripts/mac-sign.js), with the
// per-file options electron-builder passes it: hardened runtime, the app's
// entitlements on the bundle, the inherit entitlements on everything inside
// it, and the Plugin Helper's own entitlements (mac-sign.js swaps those in).
//
// Usage: node scripts/fork/sign-macos-app.mjs <Paseo.app> <identity> [keychain]
//
// The identity is "-" (ad-hoc) or a self-signed certificate, which Apple does
// not trust, so identity validation is off and the signature has no timestamp.
// Neither carries an Apple Team ID, and library validation refuses any library
// without one, so the app could not load Electron Framework. The app and
// inherit entitlements therefore get com.apple.security.cs.disable-library-validation,
// added to copies of upstream's files here so the copies never drift. The
// Plugin Helper's entitlements already have it.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const desktopDir = path.resolve(import.meta.dirname, "../../packages/desktop");
const require = createRequire(import.meta.url);
const { createMacSigner } = require(path.join(desktopDir, "scripts/mac-sign.js"));

const [appArg, identity, keychain] = process.argv.slice(2);
if (!appArg || !identity) {
  console.error("usage: sign-macos-app.mjs <Paseo.app> <identity> [keychain]");
  process.exit(1);
}
const app = path.resolve(appArg);

const entitlementsDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-fork-entitlements-"));
try {
  const appEntitlements = withoutLibraryValidation("entitlements.mac.plist", entitlementsDir);
  const inheritEntitlements = withoutLibraryValidation(
    "entitlements.mac.inherit.plist",
    entitlementsDir,
  );
  await createMacSigner()({
    app,
    identity,
    identityValidation: false,
    keychain: keychain || undefined,
    platform: "darwin",
    type: "distribution",
    optionsForFile: (filePath) => ({
      entitlements: filePath === app ? appEntitlements : inheritEntitlements,
      hardenedRuntime: true,
      timestamp: "none",
    }),
  });
} finally {
  fs.rmSync(entitlementsDir, { recursive: true, force: true });
}

// Copies upstream's build/<name> into dir with library validation turned off.
function withoutLibraryValidation(name, dir) {
  const copy = path.join(dir, name);
  fs.copyFileSync(path.join(desktopDir, "build", name), copy);
  // plutil reads dots as a key path, so the key's own dots are escaped.
  const key = "com.apple.security.cs.disable-library-validation".replaceAll(".", "\\.");
  execFileSync("plutil", ["-replace", key, "-bool", "YES", copy]);
  return copy;
}
