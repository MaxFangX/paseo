import { describe, expect, it } from "vitest";
import { createBypassAutoDeny, denialMessage, type ToolPrompt } from "./auto-deny.js";

const RM: ToolPrompt = {
  id: "request-1",
  provider: "claude",
  name: "Bash",
  kind: "tool",
  description: "Dangerous rm operation not ruled out",
};

function scenario(options: { mode?: string | null; enabled?: boolean; gone?: boolean } = {}) {
  const denied: { requestId: string; message: string }[] = [];
  const logged: string[] = [];
  const currentModeId = options.mode === undefined ? "bypassPermissions" : options.mode;
  const agent = {
    refresh: async () => (options.gone ? null : { agent: { currentModeId } }),
    async respondToPermission(input: {
      requestId: string;
      response: { behavior: "deny"; message: string };
    }) {
      denied.push({ requestId: input.requestId, message: input.response.message });
    },
  };
  const autoDeny = createBypassAutoDeny({
    settings: () => ({ enabled: options.enabled ?? true }),
    log: (message) => logged.push(message),
  });
  return {
    denied,
    logged,
    agent,
    request: (request: ToolPrompt = RM) => autoDeny.permissionRequested("agent-1", request, agent),
  };
}

describe("bypass auto-deny", () => {
  it("denies a tool prompt of a Claude agent in Bypass mode, with Claude's reason", async () => {
    const { denied, logged, request } = scenario();

    expect(await request()).toBe(true);

    expect(denied).toEqual([{ requestId: "request-1", message: denialMessage(RM) }]);
    expect(denied[0].message).toContain(
      "Its reason: Dangerous rm operation not ruled out. If the step",
    );
    expect(logged).toEqual(["Denied Bash for agent agent-1 in Bypass mode"]);
  });

  it("says why without a reason from Claude", () => {
    const message = denialMessage({ ...RM, description: undefined });

    expect(message).not.toContain("Its reason");
    expect(message).toContain("Paseo denied this automatically");
  });

  it.each(["default", "acceptEdits", "plan", "auto", null])(
    "leaves a prompt in mode %s for the user",
    async (mode) => {
      const { denied, request } = scenario({ mode });

      expect(await request()).toBe(false);
      expect(denied).toEqual([]);
    },
  );

  it.each(["question", "plan", "mode", "other"])(
    "leaves a %s request for the user",
    async (kind) => {
      const { denied, request } = scenario();

      expect(await request({ ...RM, kind })).toBe(false);
      expect(denied).toEqual([]);
    },
  );

  it("leaves another provider's prompt alone", async () => {
    const { denied, request } = scenario();

    expect(await request({ ...RM, provider: "codex" })).toBe(false);
    expect(denied).toEqual([]);
  });

  it("does nothing when switched off or when the agent is gone", async () => {
    const off = scenario({ enabled: false });
    const gone = scenario({ gone: true });

    expect(await off.request()).toBe(false);
    expect(await gone.request()).toBe(false);
    expect([...off.denied, ...gone.denied]).toEqual([]);
  });

  it("reports a request that was answered first, and does not throw", async () => {
    const { agent, logged, request } = scenario();
    agent.respondToPermission = async () => {
      throw new Error("Permission request not found");
    };

    expect(await request()).toBe(false);
    expect(logged).toEqual([
      "Could not deny Bash for agent agent-1: Error: Permission request not found",
    ]);
  });
});
