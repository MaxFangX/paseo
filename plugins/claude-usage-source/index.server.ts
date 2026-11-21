import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema, type UsageInput } from "./shared/input.js";
import { discover, fetchUsage } from "./server/usage.js";
import { createSpendDetails } from "./server/spend/spend-details.js"; // PATCH(usage-spend-share)

const CLAUDE_USAGE_CACHE_TTL_MS = 15 * 60_000;

export default function contribute(server: PluginServerContext) {
  // PATCH(usage-spend-share): a usage fetch carries no daemon connection, so keep a hook's.
  let paseo: PluginHookContext["paseo"] | undefined;
  const keepPaseo = (context: PluginHookContext) => {
    paseo = context.paseo;
  };
  server.addHook("agent.turn.before", async (_event, context) => keepPaseo(context));
  server.addHook("agent.turn.after", async (_event, context) => keepPaseo(context));
  const spend = createSpendDetails({ paseo: () => paseo, log: (message) => console.log(message) });

  server.registerUsageSource({
    id: "claude",
    label: "Claude",
    icon: "icon.svg",
    provider: "claude",
    providers: ["claude", "pi"],
    cacheTtlMs: CLAUDE_USAGE_CACHE_TTL_MS,
    input: inputSchema,
    discover: (scope) => discover(scope),
    // PATCH(usage-spend-share)
    fetch: async (input: UsageInput) => spend.append(await fetchUsage(input), input),
  });
  return () => {};
}
