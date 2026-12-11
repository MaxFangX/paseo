// PATCH(bypass-auto-deny): fork-only module.
//
// In Bypass, upstream approves Claude's own safety checks before any prompt exists
// (bypass-approval.ts). The bypass-auto-deny plugin denies Bypass tool prompts instead, and it
// decides first: while it runs with its setting on, that approval is off, so those checks reach
// it as prompts. When the plugin is off or not running, upstream's approval applies.
import { settingsRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { bypassApprovesAsk as upstreamBypassApprovesAsk } from "./bypass-approval.js";

const PLUGIN_ID = "bypass-auto-deny";
const readSettings = settingsRpc(PLUGIN_ID).read;
/** The plugin's own switch; see plugins/bypass-auto-deny/shared/settings.ts. */
const switchSchema = z.object({ enabled: z.boolean() });

let pluginDecides = false;

export function bypassApprovesAsk(...args: Parameters<typeof upstreamBypassApprovesAsk>): boolean {
  return !pluginDecides && upstreamBypassApprovesAsk(...args);
}

export interface BypassAutoDenyPluginHost {
  catalog(): ReadonlyArray<{ id: string }>;
  subscribe(listener: (pluginId: string) => void): () => void;
  subscribeSettings(listener: (pluginId: string, settingsId: string) => void): () => void;
  invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
}

/** Whether the plugin runs with its setting on. Unreadable settings are its defaults: on. */
async function pluginDecidesNow(plugins: BypassAutoDenyPluginHost): Promise<boolean> {
  if (!plugins.catalog().some((plugin) => plugin.id === PLUGIN_ID)) return false;
  try {
    const settings = await readSettings.output.parseAsync(
      await plugins.invokePluginRpc(PLUGIN_ID, readSettings.name, {}),
    );
    if (settings.status !== "ready") return true;
    return switchSchema.safeParse(settings.values).data?.enabled ?? true;
  } catch {
    // The plugin stopped while answering; its stop notifies again.
    return false;
  }
}

/** Keeps the gate in step with the plugin; returns the function that stops following it. */
export function followBypassAutoDeny(plugins: BypassAutoDenyPluginHost): () => void {
  let latest = 0;
  const refresh = (pluginId: string) => {
    if (pluginId !== PLUGIN_ID) return;
    const current = ++latest;
    void pluginDecidesNow(plugins).then((decides) => {
      if (current === latest) pluginDecides = decides;
      return undefined;
    });
  };
  const stopStatus = plugins.subscribe(refresh);
  const stopSettings = plugins.subscribeSettings(refresh);
  refresh(PLUGIN_ID);
  return () => {
    stopStatus();
    stopSettings();
    latest += 1;
    pluginDecides = false;
  };
}
