import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BypassAutoDenyScreen } from "./client/settings.js";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "bypass-auto-deny",
    title: "Bypass auto-deny",
    icon: "ShieldX",
    Component: BypassAutoDenyScreen,
  });
  return () => {};
}
