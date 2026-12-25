import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdleCompaction, type IdleAgent } from "./idle-compaction.js";
import {
  idleCompactionSettings,
  type IdleCompactionSettings,
  type ProviderSettings,
} from "../shared/settings.js";

const MINUTE = 60_000;
const DEFAULTS = idleCompactionSettings.schema.parse({});

function codexOn(overrides: Partial<ProviderSettings> = {}): Partial<IdleCompactionSettings> {
  return { codex: { ...DEFAULTS.codex, enabled: true, ...overrides } };
}

function scenario(overrides: Partial<IdleCompactionSettings> = {}, provider = "claude") {
  const settings = { ...DEFAULTS, ...overrides };
  const state = {
    provider,
    status: "idle" as string | null,
    archivedAt: null as string | null,
    pendingPermissions: [] as unknown[],
    usedTokens: 400_000,
    lastResponseAt: null as string | null,
    metadata: {} as Record<string, unknown>,
    refreshes: 0,
  };
  const sent: string[] = [];
  const agent: IdleAgent = {
    get status() {
      return state.status;
    },
    get archivedAt() {
      return state.archivedAt;
    },
    get pendingPermissions() {
      return state.pendingPermissions;
    },
    get lastUsage() {
      return { contextWindowUsedTokens: state.usedTokens };
    },
    get metadata() {
      return state.metadata;
    },
    current: () => ({ provider: state.provider, lastResponseAt: state.lastResponseAt }),
    async refresh() {
      state.refreshes += 1;
      return null;
    },
    async send(text) {
      sent.push(text);
    },
  };
  const compaction = createIdleCompaction({
    settings: () => settings,
    agent: () => agent,
    log: () => {},
  });
  // The agent's turn ends on the provider it is on now.
  const turnEnded = () => compaction.turnEnded("agent", state.provider);
  return { compaction, turnEnded, settings, state, sent };
}

describe("idle compaction", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("compacts a large agent once the idle time has passed", async () => {
    const { sent, turnEnded } = scenario();
    await turnEnded();

    await vi.advanceTimersByTimeAsync(50 * MINUTE - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(["/compact"]);
  });

  it("does not compact after a new turn starts", async () => {
    const { compaction, sent, turnEnded } = scenario();
    await turnEnded();
    await vi.advanceTimersByTimeAsync(49 * MINUTE);
    compaction.turnStarted("agent");

    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(sent).toEqual([]);
  });

  it("counts the idle time from the latest turn's end", async () => {
    const { compaction, sent, turnEnded } = scenario();
    await turnEnded();
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    compaction.turnStarted("agent");
    await turnEnded();

    await vi.advanceTimersByTimeAsync(49 * MINUTE);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(sent).toEqual(["/compact"]);
  });

  it("counts the idle time from the last answer, which a refused turn leaves alone", async () => {
    const { state, sent, turnEnded } = scenario();
    state.lastResponseAt = new Date(Date.now() - 40 * MINUTE).toISOString();
    await turnEnded();

    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(["/compact"]);
  });

  it("compacts at once when the idle time has already passed since the last answer", async () => {
    const { state, sent, turnEnded } = scenario();
    state.lastResponseAt = new Date(Date.now() - 55 * MINUTE).toISOString();
    await turnEnded();

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["/compact"]);
  });

  it("leaves an agent alone whose cache expired before the turn ended", async () => {
    const { state, sent, turnEnded } = scenario();
    state.lastResponseAt = new Date(Date.now() - 61 * MINUTE).toISOString();
    await turnEnded();

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(sent).toEqual([]);
  });

  it("never compacts at or past the cache's lifetime, when the daemon closes idle runtimes", async () => {
    const { sent, turnEnded } = scenario({ idleMinutes: 60 });
    await turnEnded();

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(sent).toEqual([]);
  });

  it("arms one timer for turn ends that refresh at the same time", async () => {
    const { sent, turnEnded } = scenario();
    await Promise.all([turnEnded(), turnEnded()]);

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(sent).toEqual(["/compact"]);
  });

  it("arms nothing once closed", async () => {
    const { compaction, sent, turnEnded } = scenario();
    const ended = turnEnded();
    compaction.close();
    await ended;

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(sent).toEqual([]);
  });

  it("leaves an agent at or under the threshold alone", async () => {
    const { state, sent, turnEnded } = scenario();
    state.usedTokens = 150_000;
    await turnEnded();

    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    expect(sent).toEqual([]);
  });

  it.each([
    ["running", { status: "running" }],
    ["closed", { status: "closed" }],
    ["archived", { archivedAt: "2026-11-20T00:00:00.000Z" }],
    ["waiting on a permission", { pendingPermissions: [{}] }],
  ])("leaves an agent that is %s alone", async (_name, change) => {
    const { state, sent, turnEnded } = scenario();
    Object.assign(state, change);
    await turnEnded();

    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    expect(sent).toEqual([]);
  });

  it("does not compact again when its own compaction ends", async () => {
    const { compaction, sent, turnEnded } = scenario();
    await turnEnded();
    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    compaction.turnStarted("agent");
    await turnEnded();

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(sent).toEqual(["/compact"]);
  });

  it("compacts again after the agent's next turn", async () => {
    const { compaction, sent, turnEnded } = scenario();
    await turnEnded();
    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    compaction.turnStarted("agent");
    await turnEnded();
    compaction.turnStarted("agent");
    await turnEnded();

    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    expect(sent).toEqual(["/compact", "/compact"]);
  });

  it("does nothing while turned off", async () => {
    const { sent, turnEnded } = scenario({ enabled: false });
    await turnEnded();

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(sent).toEqual([]);
  });

  it("uses the configured idle time and threshold", async () => {
    const { state, sent, turnEnded } = scenario({ idleMinutes: 5, thresholdTokens: 10_000 });
    state.usedTokens = 20_000;
    await turnEnded();

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(sent).toEqual(["/compact"]);
  });

  it("drops the timer of an archived agent", async () => {
    const { compaction, sent, turnEnded } = scenario();
    await turnEnded();
    compaction.forget("agent");

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(sent).toEqual([]);
  });

  it.each(["claude", "codex"])(
    "skips an armed %s timer when paused and waits for a new turn after resume",
    async (provider) => {
      const { compaction, sent, state, turnEnded } = scenario(codexOn(), provider);
      await turnEnded();
      state.metadata["paseo.idleCompactionPaused"] = true;
      await vi.advanceTimersByTimeAsync(50 * MINUTE);
      expect(sent).toEqual([]);

      delete state.metadata["paseo.idleCompactionPaused"];
      await vi.advanceTimersByTimeAsync(50 * MINUTE);
      expect(sent).toEqual([]);

      compaction.turnStarted("agent");
      await turnEnded();
      await vi.advanceTimersByTimeAsync(50 * MINUTE);
      expect(sent).toEqual(["/compact"]);
    },
  );

  it("keeps the original deadline when resumed before the timer fires", async () => {
    const { sent, state, turnEnded } = scenario();
    state.metadata["paseo.idleCompactionPaused"] = true;
    await turnEnded();
    await vi.advanceTimersByTimeAsync(49 * MINUTE);
    delete state.metadata["paseo.idleCompactionPaused"];
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(sent).toEqual(["/compact"]);
  });

  it.each(["claude", "codex"])(
    "leaves a %s agent alone while a switch waits for its next message",
    async (provider) => {
      const { sent, state, turnEnded } = scenario(codexOn(), provider);
      state.metadata = {
        "paseo.deferredProviderSwitch": { provider: "opencode", requestedAt: "2026-12-22T00:00Z" },
      };
      await turnEnded();

      await vi.advanceTimersByTimeAsync(50 * MINUTE);
      expect(sent).toEqual([]);
    },
  );

  it("compacts an agent whose switch failed, as that switch is not retried", async () => {
    const { sent, state, turnEnded } = scenario();
    state.metadata = {
      "paseo.deferredProviderSwitch": {
        provider: "codex",
        requestedAt: "2026-12-22T00:00Z",
        failure: { message: "No such model", at: "2026-12-22T00:01Z" },
      },
    };
    await turnEnded();

    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    expect(sent).toEqual(["/compact"]);
  });

  it("leaves an agent alone that moved to another provider since its turn ended", async () => {
    const { sent, state, turnEnded } = scenario(codexOn(), "codex");
    await turnEnded();
    state.provider = "claude";

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(sent).toEqual([]);
  });

  it("leaves other providers' agents alone, without looking them up", async () => {
    const { sent, state, turnEnded } = scenario(codexOn(), "opencode");
    await turnEnded();

    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(sent).toEqual([]);
    expect(state.refreshes).toBe(0);
  });

  describe("for Codex", () => {
    it("is off by default, also where Claude's is on", async () => {
      const { sent, state, turnEnded } = scenario({}, "codex");
      await turnEnded();

      await vi.advanceTimersByTimeAsync(120 * MINUTE);
      expect(sent).toEqual([]);
      expect(state.refreshes).toBe(0);
    });

    it("stays off in a document saved before it had settings, as Claude's does", () => {
      const saved = { enabled: false, idleMinutes: 50, thresholdTokens: 250_000 };
      expect(idleCompactionSettings.schema.parse(saved)).toEqual({
        ...saved,
        codex: { enabled: false, idleMinutes: 50, thresholdTokens: 150_000 },
      });
    });

    it("compacts a large agent once turned on", async () => {
      const { sent, turnEnded } = scenario(codexOn(), "codex");
      await turnEnded();

      await vi.advanceTimersByTimeAsync(50 * MINUTE - 1);
      expect(sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toEqual(["/compact"]);
    });

    it("uses its own idle time and threshold, apart from Claude's", async () => {
      const { sent, state, turnEnded } = scenario(
        { enabled: false, ...codexOn({ idleMinutes: 5, thresholdTokens: 10_000 }) },
        "codex",
      );
      state.usedTokens = 20_000;
      await turnEnded();

      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(sent).toEqual(["/compact"]);
    });

    it("leaves an agent at or under its threshold alone", async () => {
      const { sent, state, turnEnded } = scenario(codexOn({ thresholdTokens: 400_000 }), "codex");
      state.usedTokens = 400_000;
      await turnEnded();

      await vi.advanceTimersByTimeAsync(50 * MINUTE);
      expect(sent).toEqual([]);
    });

    it("never compacts at or past 60 minutes, when the daemon closes idle runtimes", async () => {
      const { sent, turnEnded } = scenario(codexOn({ idleMinutes: 60 }), "codex");
      await turnEnded();

      await vi.advanceTimersByTimeAsync(120 * MINUTE);
      expect(sent).toEqual([]);
    });

    it("does not compact again when its own compaction ends", async () => {
      const { compaction, sent, turnEnded } = scenario(codexOn(), "codex");
      await turnEnded();
      await vi.advanceTimersByTimeAsync(50 * MINUTE);
      compaction.turnStarted("agent");
      await turnEnded();

      await vi.advanceTimersByTimeAsync(120 * MINUTE);
      expect(sent).toEqual(["/compact"]);
    });
  });
});
