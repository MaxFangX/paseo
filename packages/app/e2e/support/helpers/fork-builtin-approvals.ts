// PATCH(e2e-builtin-approvals): fork-only helper.
//
// The fork's built-ins bypass-auto-deny and idle-compaction ship client bundles, and upstream's
// ship none, so on the fork every spec that opens the app meets the "Allow plugin in this app?"
// sheet. This approves those two on each host the app knows when a page loads, through their own
// approval records. The global bypass stays off, and every other plugin still asks.
import type { Page } from "@playwright/test";

const FORK_BUILTIN_CLIENT_PLUGINS = ["bypass-auto-deny", "idle-compaction"];

/** Call after the fixture seeds the daemon registry: init scripts run in the order added. */
export async function approveForkBuiltinPlugins(page: Page): Promise<void> {
  await page.addInitScript((pluginIds) => {
    const approvalsKey = "@paseo:plugin-execution-approvals";
    const hosts: Array<{ serverId?: string }> = JSON.parse(
      localStorage.getItem("@paseo:daemon-registry") ?? "[]",
    );
    const serverIds = hosts.flatMap((host) => (host.serverId ? [host.serverId] : []));
    if (serverIds.length === 0) return;
    const approvals: Record<string, Record<string, string>> = JSON.parse(
      localStorage.getItem(approvalsKey) ?? "{}",
    );
    for (const serverId of serverIds) {
      const decisions = (approvals[serverId] ??= {});
      // A decision a spec stored stands.
      for (const pluginId of pluginIds) decisions[pluginId] ??= "approved";
    }
    localStorage.setItem(approvalsKey, JSON.stringify(approvals));
  }, FORK_BUILTIN_CLIENT_PLUGINS);
}
