// Fork-only (maxfangx): `paseo heartbeat ls`. A heartbeat is a schedule that
// prompts an existing agent, which `paseo schedule ls` hides without --all.
import type { Command } from "commander";
import type { CommandOptions, ListResult } from "../../output/index.js";
import { withOutput } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { scheduleSchema } from "../schedule/schema.js";
import {
  connectScheduleClient,
  toScheduleCommandError,
  toScheduleRow,
  type ScheduleRow,
} from "../schedule/shared.js";

interface HeartbeatLsOptions extends CommandOptions {
  all?: boolean;
}

export function addHeartbeatLsCommand(heartbeat: Command): void {
  addJsonAndDaemonHostOptions(
    heartbeat
      .command("ls")
      .description("List this agent's heartbeats, or every agent's from a plain shell")
      .option("--all", "List every agent's heartbeats"),
  ).action(withOutput(runHeartbeatLsCommand));
}

async function runHeartbeatLsCommand(
  options: HeartbeatLsOptions,
  _command: Command,
): Promise<ListResult<ScheduleRow>> {
  // Without a calling agent, as from a plain shell, every agent's heartbeats are listed.
  const agentId = options.all ? undefined : process.env.PASEO_AGENT_ID?.trim();
  const { client } = await connectScheduleClient(options.daemonTarget);
  try {
    const payload = await client.scheduleList();
    if (payload.error) {
      throw new Error(payload.error);
    }
    const heartbeats = payload.schedules.filter(
      (schedule) =>
        schedule.target.type === "agent" && (!agentId || schedule.target.agentId === agentId),
    );
    return { type: "list", data: heartbeats.map(toScheduleRow), schema: scheduleSchema };
  } catch (error) {
    throw toScheduleCommandError("HEARTBEAT_LIST_FAILED", "list heartbeats", error);
  } finally {
    await client.close().catch(() => undefined);
  }
}
