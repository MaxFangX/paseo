// PATCH(confidential-provider): fork-only. Which provider a daemon asks to name a new workspace.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";

import type {
  AgentLaunchContext,
  AgentMode,
  AgentModelDefinition,
  AgentSession,
  AgentSessionConfig,
} from "./agent/agent-sdk-types.js";
import { MockLoadTestAgentClient } from "./agent/providers/mock-load-test-agent.js";
import { DaemonClient } from "./test-utils/index.js";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";

const NAMING_AGENT_TITLE = "Branch name generator";

/** A mock provider that records each naming session the daemon opens on it. */
class NamingRecorderClient extends MockLoadTestAgentClient {
  constructor(
    override readonly provider: string,
    private readonly modelId: string,
    private readonly namedBy: string[],
  ) {
    super();
  }

  override async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    if (config.title === NAMING_AGENT_TITLE) this.namedBy.push(this.provider);
    return super.createSession(config, launchContext);
  }

  override async fetchCatalog(): Promise<{ models: AgentModelDefinition[]; modes: AgentMode[] }> {
    return {
      models: [{ provider: this.provider, id: this.modelId, label: this.modelId, isDefault: true }],
      modes: [],
    };
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

/** A daemon with `mock`, which the built-in naming order picks, and confidential `sealed`. */
async function startDaemon() {
  const namedBy: string[] = [];
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    isDev: true, // registers the `mock` provider that `sealed` extends
    agentClients: {
      mock: new NamingRecorderClient("mock", "gpt-5.4-mini", namedBy),
      sealed: new NamingRecorderClient("sealed", "ten-second-stream", namedBy),
    },
    providerOverrides: {
      claude: { enabled: false },
      codex: { enabled: false },
      copilot: { enabled: false },
      opencode: { enabled: false },
      pi: { enabled: false },
      omp: { enabled: false },
      "mock-slow": { enabled: false },
      sealed: { extends: "mock", label: "Sealed", enabled: true, confidential: true },
    },
  });
  cleanups.push(() => daemon.close());

  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.1.82",
  });
  cleanups.push(() => client.close().catch(() => undefined));
  await client.connect();

  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-confidential-naming-"));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));

  return { client, cwd, namedBy };
}

test("a workspace created with a confidential provider's agent is named by that provider", async () => {
  const { client, cwd, namedBy } = await startDaemon();

  const created = await client.createWorkspace({
    source: { kind: "directory", path: cwd },
    agent: {
      config: { provider: "sealed", cwd, model: "ten-second-stream" },
      initialPrompt: "Fix the login flow",
    },
  });
  expect(created.error ?? null).toBeNull();

  await expect.poll(() => namedBy, { timeout: 10_000 }).toEqual(["sealed"]);
}, 30_000);

test("a workspace created with another provider's agent is named in the usual order", async () => {
  const { client, cwd, namedBy } = await startDaemon();

  const created = await client.createWorkspace({
    source: { kind: "directory", path: cwd },
    agent: {
      config: { provider: "mock", cwd, model: "ten-second-stream" },
      initialPrompt: "Fix the login flow",
    },
  });
  expect(created.error ?? null).toBeNull();

  await expect.poll(() => namedBy, { timeout: 10_000 }).toEqual(["mock"]);
}, 30_000);

test("a prompt whose provider the client does not say is not sent for naming", async () => {
  const { client, cwd, namedBy } = await startDaemon();

  // Naming runs in order, so once the second workspace is named the first one's turn has passed.
  const unknown = await client.createWorkspace({
    source: { kind: "directory", path: cwd },
    firstAgentContext: { prompt: "Fix the login flow", attachments: [] },
  });
  const known = await client.createWorkspace({
    source: { kind: "directory", path: cwd },
    firstAgentContext: { prompt: "Fix the signup flow", attachments: [], provider: "mock" },
  });
  expect(unknown.error ?? known.error ?? null).toBeNull();

  await expect.poll(() => namedBy, { timeout: 10_000 }).toEqual(["mock"]);
}, 30_000);

test("a prompt whose provider is not said goes to a confidential provider of the configured list", async () => {
  const { client, cwd, namedBy } = await startDaemon();
  await client.patchDaemonConfig({
    metadataGeneration: {
      providers: [
        { provider: "sealed", model: "ten-second-stream" },
        { provider: "mock", model: "gpt-5.4-mini" },
      ],
    },
  });

  const created = await client.createWorkspace({
    source: { kind: "directory", path: cwd },
    firstAgentContext: { prompt: "Fix the login flow", attachments: [] },
  });
  expect(created.error ?? null).toBeNull();

  await expect.poll(() => namedBy, { timeout: 10_000 }).toEqual(["sealed"]);
}, 30_000);
