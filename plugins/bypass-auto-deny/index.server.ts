import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createBypassAutoDeny } from "./server/auto-deny.js";
import { bypassAutoDenySettings } from "./shared/settings.js";

export default function contribute(server: PluginServerContext) {
  const store = server.registerSettings(bypassAutoDenySettings);
  // Defaults apply until the stored document is read, and while it is invalid.
  let settings = bypassAutoDenySettings.schema.parse({});
  const stopSettings = store.subscribe((state) => {
    if (state.status === "ready") settings = state.values;
  });
  void store.read().then((state) => {
    if (state.status === "ready") settings = state.values;
    return undefined;
  });

  const autoDeny = createBypassAutoDeny({
    settings: () => settings,
    log: (message) => console.log(message),
  });
  server.on("agent.permission_requested", async (event, context) => {
    await autoDeny.permissionRequested(
      event.agent.id,
      event.request,
      context.paseo.agents.ref(event.agent.id),
    );
  });

  return () => stopSettings();
}
