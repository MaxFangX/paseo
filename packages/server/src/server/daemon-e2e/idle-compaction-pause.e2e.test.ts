// PATCH(idle-compaction-pause)
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { expect, test, vi } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const paused = { ticket: "T2957", "paseo.idleCompactionPaused": true };

test("pause follows a running agent through idle, close, daemon restart and reopen", async () => {
  const gate = Promise.withResolvers<void>();
  const onStartTurn = vi.fn();
  const agentClients = createTestAgentClients({
    onStartTurn,
    beforeTurnComplete: () => gate.promise,
  });
  let host = await createTestPaseoDaemon({ agentClients, cleanup: false });
  const paseoHomeRoot = dirname(host.paseoHome);
  const workDir = host.workDir;
  const connect = async () => {
    const client = new DaemonClient({ url: `ws://127.0.0.1:${host.port}/ws` });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    return client;
  };
  let client = await connect();
  try {
    expect(client.getLastServerInfoMessage()?.features?.agentIdleCompactionPause).toBe(true);
    const { id } = await client.createAgent({
      provider: "claude",
      cwd: workDir,
      metadata: { ticket: "T2957" },
    });
    await client.sendMessage(id, "first");
    await expect.poll(() => host.daemon.agentManager.getAgent(id)?.lifecycle).toBe("running");
    expect(await client.setAgentIdleCompactionPaused(id, true)).toBe(true);
    expect((await client.fetchAgent(id))?.agent).toMatchObject({
      status: "running",
      metadata: paused,
    });
    gate.resolve();
    expect((await client.waitForFinish(id, 5000)).status).toBe("idle");
    expect((await client.fetchAgent(id))?.agent.metadata).toEqual(paused);
    await host.daemon.agentManager.closeAgent(id);
    await client.close();
    await host.close();

    host = await createTestPaseoDaemon({ agentClients, paseoHomeRoot, workDir, cleanup: false });
    client = await connect();
    expect((await client.fetchAgent(id))?.agent.metadata).toEqual(paused);
    expect(host.daemon.agentManager.getAgent(id)).toBeNull();
    await client.sendMessage(id, "second");
    expect((await client.waitForFinish(id, 5000)).status).toBe("idle");
    expect((await client.fetchAgent(id))?.agent.metadata).toEqual(paused);
    expect(await client.setAgentIdleCompactionPaused(id, false)).toBe(false);
    expect((await client.fetchAgent(id))?.agent.metadata).toEqual({ ticket: "T2957" });
    expect(onStartTurn).toHaveBeenCalledTimes(2);
  } finally {
    gate.resolve();
    await client.close();
    await host.close();
    await Promise.all(
      [paseoHomeRoot, workDir].map((dir) => rm(dir, { recursive: true, force: true })),
    );
  }
});

test("closed agents push both changes without loading a runtime", async () => {
  const host = await createTestPaseoDaemon();
  const url = `ws://127.0.0.1:${host.port}/ws`;
  const client = new DaemonClient({ url });
  const observer = new DaemonClient({ url });
  try {
    await Promise.all([client.connect(), observer.connect()]);
    const { id } = await client.createAgent({ provider: "codex", cwd: host.workDir });
    await host.daemon.agentManager.closeAgent(id);
    await observer.fetchAgents({ subscribe: {} });
    const updates: boolean[] = [];
    observer.subscribeRawMessages((message) => {
      if (
        message.type === "agent_update" &&
        message.payload.kind === "upsert" &&
        message.payload.agent.id === id
      ) {
        updates.push(message.payload.agent.metadata?.["paseo.idleCompactionPaused"] === true);
      }
    });
    for (const value of [true, false]) {
      expect(await client.setAgentIdleCompactionPaused(id, value)).toBe(value);
      await expect.poll(() => updates.at(-1)).toBe(value);
      expect(host.daemon.agentManager.getAgent(id)).toBeNull();
    }
    await expect(client.setAgentIdleCompactionPaused("missing", true)).rejects.toThrow(
      "Agent not found",
    );
  } finally {
    await Promise.all([client.close(), observer.close()]);
    await host.close();
  }
});
