// PATCH(deferred-provider-switch): fork-only module.
//
// `paseo agent deferred-switch set|clear|ls`: the provider switch an agent makes on its next
// message, whoever sends it (see packages/server/src/server/agent/deferred-provider-switch.ts).
// Setting one loads no agent, so it can go on every agent at once:
//
//   paseo agent deferred-switch set $(paseo ls -g -q) --profile "Sol 6.2 xhigh"
import type { Command } from "commander";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  readDeferredProviderSwitch,
  type DeferredProviderSwitch,
  type DeferredProviderSwitchTarget,
} from "@getpaseo/protocol/deferred-provider-switch";
import {
  withOutput,
  type CommandError,
  type CommandOptions,
  type ListResult,
  type OutputSchema,
} from "../../output/index.js";
import { fetchAllAgents, type AgentDirectoryClient } from "../../utils/agent-directory.js";
import { connectToDaemon } from "../../utils/client.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { parseModelOption, resolveProviderAndModel } from "../../utils/provider-model.js";

export interface DeferredSwitchRow {
  agentId: string;
  title: string | null;
  provider: string | null;
  model: string | null;
  thinking: string | null;
  mode: string | null;
  requestedAt: string | null;
  /** Why the agent's switch wasn't set, or why it failed when the agent tried it. */
  error: string | null;
}

const COLUMNS: OutputSchema<DeferredSwitchRow>["columns"] = [
  { header: "AGENT ID", field: "agentId" },
  { header: "PROVIDER", field: "provider" },
  { header: "MODEL", field: "model" },
  { header: "THINKING", field: "thinking" },
  { header: "MODE", field: "mode" },
  { header: "REQUESTED AT", field: "requestedAt" },
  { header: "ERROR", field: "error" },
];
const setSchema: OutputSchema<DeferredSwitchRow> = { idField: "agentId", columns: COLUMNS };
const lsSchema: OutputSchema<DeferredSwitchRow> = {
  idField: "agentId",
  columns: [COLUMNS[0]!, { header: "TITLE", field: "title" }, ...COLUMNS.slice(1)],
};

export interface DeferredSwitchSetOptions extends CommandOptions {
  profile?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  mode?: string;
}

export type DeferredSwitchClient = Pick<
  DaemonClient,
  "getLastServerInfoMessage" | "getDaemonConfig" | "setDeferredProviderSwitch" | "close"
> &
  AgentDirectoryClient;

type Connect = (options: Parameters<typeof connectToDaemon>[0]) => Promise<DeferredSwitchClient>;

export function addDeferredSwitchCommand(agent: Command): void {
  const group = agent
    .command("deferred-switch")
    .description("Switch agents to another provider on their next message");

  addJsonAndDaemonHostOptions(
    group
      .command("set")
      .description("Set the switch each agent makes on its next message. Loads no agent.")
      .argument("<agents...>", "Agent IDs, prefixes, or names")
      .option("--profile <name>", "Switch to an agent profile, by name or ID")
      .option("--provider <provider>", "Switch to a provider, or provider/model")
      .option("--model <model>", "Model to switch to; need not be in the provider's list")
      .option("--thinking <id>", "Thinking option ID")
      .option("--mode <id>", "Mode ID"),
  ).action(
    withOutput((agentIds: string[], options: DeferredSwitchSetOptions, _command: Command) =>
      setDeferredSwitches(agentIds, options),
    ),
  );

  addJsonAndDaemonHostOptions(
    group
      .command("clear")
      .description("Clear the switch on each agent")
      .argument("<agents...>", "Agent IDs, prefixes, or names"),
  ).action(
    withOutput((agentIds: string[], options: CommandOptions, _command: Command) =>
      clearDeferredSwitches(agentIds, options),
    ),
  );

  addJsonAndDaemonHostOptions(
    group.command("ls").description("List the agents that have a deferred switch"),
  ).action(
    withOutput((options: CommandOptions, _command: Command) => listDeferredSwitches(options)),
  );
}

export function setDeferredSwitches(
  agentIds: string[],
  options: DeferredSwitchSetOptions,
  connect: Connect = connectToDaemon,
): Promise<ListResult<DeferredSwitchRow>> {
  return withClient(options, connect, async (client) =>
    setOnAgents(client, agentIds, await resolveTarget(client, options)),
  );
}

export function clearDeferredSwitches(
  agentIds: string[],
  options: CommandOptions,
  connect: Connect = connectToDaemon,
): Promise<ListResult<DeferredSwitchRow>> {
  return withClient(options, connect, (client) => setOnAgents(client, agentIds, null));
}

export function listDeferredSwitches(
  options: CommandOptions,
  connect: Connect = connectToDaemon,
): Promise<ListResult<DeferredSwitchRow>> {
  return withClient(options, connect, async (client) => {
    const agents = await fetchAllAgents(client, { filter: { includeArchived: true } });
    const data = agents.flatMap((agent) => {
      const deferred = readDeferredProviderSwitch(agent.metadata);
      return deferred ? [toRow(agent.id, deferred, null, agent.title)] : [];
    });
    return { type: "list", data, schema: lsSchema };
  });
}

async function withClient<T>(
  options: CommandOptions,
  connect: Connect,
  run: (client: DeferredSwitchClient) => Promise<T>,
): Promise<T> {
  const client = await connect({ target: options.daemonTarget });
  try {
    if (client.getLastServerInfoMessage()?.features?.agentDeferredProviderSwitch !== true) {
      throw {
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to use deferred provider switches.",
      } satisfies CommandError;
    }
    return await run(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function setOnAgents(
  client: DeferredSwitchClient,
  agentIds: string[],
  target: DeferredProviderSwitchTarget | null,
): Promise<ListResult<DeferredSwitchRow>> {
  const { results } = await client.setDeferredProviderSwitch(agentIds, target);
  // Every agent is reported; one that failed fails the command.
  if (results.some((result) => result.error)) process.exitCode = 1;
  const data = results.map((result) => toRow(result.agentId, result.deferredSwitch, result.error));
  return { type: "list", data, schema: setSchema };
}

/** A profile's settings, with each flag given overriding its own. */
export async function resolveTarget(
  client: Pick<DeferredSwitchClient, "getDaemonConfig">,
  options: DeferredSwitchSetOptions,
): Promise<DeferredProviderSwitchTarget> {
  const flags = {
    model: options.model === undefined ? undefined : parseModelOption(options.model),
    thinkingOptionId: nonEmpty(options.thinking, "--thinking"),
    modeId: nonEmpty(options.mode, "--mode"),
  };
  if (!options.profile) {
    const { provider, model } = resolveProviderAndModel(options);
    return { ...flags, provider, model };
  }
  if (options.provider) {
    throw {
      code: "INVALID_OPTIONS",
      message: "--profile cannot be combined with --provider",
      details: "A profile names its provider. Override its model with --model.",
    } satisfies CommandError;
  }

  const profiles = (await client.getDaemonConfig()).config.agentProfiles ?? [];
  const profile =
    profiles.find((entry) => entry.id === options.profile) ??
    profiles.find((entry) => entry.name === options.profile);
  if (!profile) {
    throw {
      code: "PROFILE_NOT_FOUND",
      message: `No agent profile named ${options.profile}`,
      details: `Profiles: ${profiles.map((entry) => entry.name).join(", ") || "none"}`,
    } satisfies CommandError;
  }
  // COMPAT(featureValues): a legacy profile keeps its options there. An `options` key wins.
  const providerOptions = { ...profile.featureValues, ...profile.options };
  return {
    provider: profile.provider,
    model: flags.model ?? profile.model,
    thinkingOptionId: flags.thinkingOptionId ?? profile.thinkingOptionId,
    modeId: flags.modeId ?? profile.modeId,
    ...(Object.keys(providerOptions).length > 0 ? { providerOptions } : {}),
  };
}

function nonEmpty(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) {
    throw { code: "INVALID_OPTIONS", message: `${flag} cannot be empty` } satisfies CommandError;
  }
  return trimmed;
}

function toRow(
  agentId: string,
  deferred: DeferredProviderSwitch | null,
  error: string | null,
  title: string | null = null,
): DeferredSwitchRow {
  return {
    agentId,
    title,
    provider: deferred?.provider ?? null,
    model: deferred?.model ?? null,
    thinking: deferred?.thinkingOptionId ?? null,
    mode: deferred?.modeId ?? null,
    requestedAt: deferred?.requestedAt ?? null,
    error: error ?? deferred?.failure?.message ?? null,
  };
}
