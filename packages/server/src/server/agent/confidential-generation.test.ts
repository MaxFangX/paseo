import { describe, expect, test } from "vitest";

import type { ProviderSnapshotEntry } from "./agent-sdk-types.js";
import {
  confidentialProviderIds,
  firstAgentSource,
  firstAgentSourceFromArg,
  resolveCheckoutSource,
  resolveGenerationProviders,
  type CheckoutAgent,
  type ResolveGenerationProvidersOptions,
} from "./confidential-generation.js";

const READY = "ready" as const;

const CLAUDE: ProviderSnapshotEntry = {
  provider: "claude",
  status: READY,
  enabled: true,
  models: [
    { provider: "claude", id: "claude-opus", label: "Opus", isDefault: true },
    { provider: "claude", id: "claude-haiku", label: "Haiku" },
  ],
};
const SEALED: ProviderSnapshotEntry = {
  provider: "sealed",
  status: READY,
  enabled: true,
  models: [
    { provider: "sealed", id: "deepseek-large", label: "DeepSeek", isDefault: true },
    { provider: "sealed", id: "deepseek-small", label: "DeepSeek small" },
  ],
};

const VAULT: ProviderSnapshotEntry = {
  provider: "vault",
  status: READY,
  enabled: true,
  models: [{ provider: "vault", id: "kimi-pro", label: "Kimi Pro", isDefault: true }],
};

const DEEPSEEK_FIRST = {
  metadataGeneration: {
    providers: [
      { provider: "sealed", model: "deepseek-small" },
      { provider: "claude", model: "claude-haiku" },
    ],
  },
};

class ProviderSnapshots {
  constructor(
    private readonly entries: ProviderSnapshotEntry[],
    private readonly confidential: string[],
  ) {}

  async listProviders() {
    return this.entries;
  }

  confidentialProviderIds(): ReadonlySet<string> {
    return new Set(this.confidential);
  }
}

function resolve(
  overrides: Partial<ResolveGenerationProvidersOptions> & { confidential?: string[] } = {},
) {
  const { confidential = ["sealed", "vault"], ...options } = overrides;
  return resolveGenerationProviders({
    cwd: "/tmp/repo",
    providerSnapshotManager: new ProviderSnapshots([CLAUDE, SEALED, VAULT], confidential),
    source: undefined,
    unknownSource: "none",
    ...options,
  });
}

describe("resolveGenerationProviders", () => {
  test("keeps a confidential provider's content on its own model", async () => {
    const providers = await resolve({
      source: { provider: "sealed", model: "deepseek-small" },
      currentSelection: { provider: "claude", model: "claude-opus" },
    });

    expect(providers).toEqual([{ provider: "sealed", model: "deepseek-small" }]);
  });

  test("uses the confidential provider's default model when the source names none", async () => {
    const providers = await resolve({ source: { provider: "sealed" } });

    expect(providers).toEqual([{ provider: "sealed", model: "deepseek-large" }]);
  });

  test("drops the configured list's other providers for confidential content", async () => {
    const providers = await resolve({
      source: { provider: "sealed" },
      daemonConfig: {
        metadataGeneration: { providers: [{ provider: "claude", model: "claude-haiku" }] },
      },
    });

    expect(providers).toEqual([{ provider: "sealed", model: "deepseek-large" }]);
  });

  test("tries the configured list's confidential providers before the source's own model", async () => {
    const providers = await resolve({
      source: { provider: "vault" },
      daemonConfig: DEEPSEEK_FIRST,
    });

    expect(providers).toEqual([
      { provider: "sealed", model: "deepseek-small" },
      { provider: "vault", model: "kimi-pro" },
    ]);
  });

  test("lists the source's own model once when the configured list names it", async () => {
    const providers = await resolve({
      source: { provider: "sealed", model: "deepseek-small" },
      daemonConfig: DEEPSEEK_FIRST,
    });

    expect(providers).toEqual([{ provider: "sealed", model: "deepseek-small" }]);
  });

  test("generates nothing for an unknown source when a provider is confidential", async () => {
    expect(await resolve({ source: undefined })).toEqual([]);
    expect(await resolve({ source: { provider: "  " } })).toEqual([]);
  });

  test("sends an unknown source to the configured list's confidential providers", async () => {
    const providers = await resolve({ source: undefined, daemonConfig: DEEPSEEK_FIRST });

    expect(providers).toEqual([{ provider: "sealed", model: "deepseek-small" }]);
  });

  test("keeps the configured order for other providers' content", async () => {
    const providers = await resolve({
      source: { provider: "claude" },
      daemonConfig: DEEPSEEK_FIRST,
    });

    expect(providers).toEqual([
      { provider: "sealed", model: "deepseek-small" },
      { provider: "claude", model: "claude-haiku" },
    ]);
  });

  test("lets an unknown source go anywhere when the caller says so", async () => {
    const providers = await resolve({ source: undefined, unknownSource: "any" });

    expect(providers).toEqual([{ provider: "claude", model: "claude-haiku" }]);
  });

  test("still confines a known confidential source when unknown sources may go anywhere", async () => {
    const providers = await resolve({ source: { provider: "sealed" }, unknownSource: "any" });

    expect(providers).toEqual([{ provider: "sealed", model: "deepseek-large" }]);
  });

  test("leaves other providers' content to the usual order", async () => {
    const providers = await resolve({
      source: { provider: "claude", model: "claude-opus" },
      currentSelection: { provider: "sealed", model: "deepseek-large" },
    });

    expect(providers).toEqual([
      { provider: "claude", model: "claude-haiku" },
      { provider: "sealed", model: "deepseek-large" },
    ]);
  });

  test("changes nothing when no provider is confidential", async () => {
    const providers = await resolve({ confidential: [], source: undefined });

    expect(providers).toEqual([{ provider: "claude", model: "claude-haiku" }]);
  });

  test("treats a manager without the lookup as having no confidential provider", async () => {
    const providers = await resolveGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: { listProviders: async () => [CLAUDE, SEALED, VAULT] },
      source: undefined,
      unknownSource: "none",
    });

    expect(providers).toEqual([{ provider: "claude", model: "claude-haiku" }]);
  });
});

describe("resolveCheckoutSource", () => {
  const snapshots = new ProviderSnapshots([CLAUDE, SEALED], ["sealed"]);
  const focused = { provider: "claude", model: "claude-opus" };

  function checkoutSource(agents: CheckoutAgent[], focusedAgent = focused) {
    return resolveCheckoutSource({
      cwd: "/tmp/repo",
      focused: focusedAgent,
      providerSnapshotManager: snapshots,
      listAgents: async () => agents,
    });
  }

  test("picks a confidential agent of the checkout over another focused agent", async () => {
    const source = await checkoutSource([
      { provider: "claude", cwd: "/tmp/repo" },
      { provider: "sealed", cwd: "/tmp/repo", config: { model: "deepseek-small" } },
    ]);

    expect(source).toEqual({ provider: "sealed", model: "deepseek-small" });
  });

  test("keeps a focused confidential agent", async () => {
    const sealedFocus = { provider: "sealed", model: "deepseek-large" };

    expect(await checkoutSource([], sealedFocus)).toBe(sealedFocus);
  });

  test("passes over agents elsewhere, archived or internal", async () => {
    const source = await checkoutSource([
      { provider: "sealed", cwd: "/tmp/other" },
      { provider: "sealed", cwd: "/tmp/repo", archivedAt: "2026-12-01T00:00:00.000Z" },
      { provider: "sealed", cwd: "/tmp/repo", internal: true },
    ]);

    expect(source).toBe(focused);
  });

  test("does not list agents when no provider is confidential", async () => {
    const source = await resolveCheckoutSource({
      cwd: "/tmp/repo",
      focused,
      providerSnapshotManager: new ProviderSnapshots([CLAUDE], []),
      listAgents: async () => {
        throw new Error("must not be listed");
      },
    });

    expect(source).toBe(focused);
  });
});

describe("confidentialProviderIds", () => {
  test("lists the providers marked confidential", () => {
    const ids = confidentialProviderIds({
      sealed: { extends: "claude", label: "Sealed", confidential: true },
      open: { extends: "claude", label: "Open", confidential: false },
      plain: { enabled: true },
    });

    expect([...ids]).toEqual(["sealed"]);
    expect(confidentialProviderIds(undefined).size).toBe(0);
  });
});

describe("firstAgentSource", () => {
  test("carries the provider and model of an agent config", () => {
    expect(firstAgentSource({ provider: "sealed", model: " deepseek-small " })).toEqual({
      provider: "sealed",
      model: "deepseek-small",
    });
    expect(firstAgentSource({ provider: "sealed", model: null })).toEqual({ provider: "sealed" });
    expect(firstAgentSource({ provider: " " })).toEqual({});
  });

  test("splits a provider/model tool argument", () => {
    expect(firstAgentSourceFromArg("sealed/deepseek-small")).toEqual({
      provider: "sealed",
      model: "deepseek-small",
    });
    expect(firstAgentSourceFromArg("opencode/vendor/model")).toEqual({
      provider: "opencode",
      model: "vendor/model",
    });
    expect(firstAgentSourceFromArg("sealed")).toEqual({ provider: "sealed" });
    expect(firstAgentSourceFromArg(undefined)).toEqual({});
  });
});
