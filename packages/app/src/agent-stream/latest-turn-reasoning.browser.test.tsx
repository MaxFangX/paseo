// PATCH(expand-latest-reasoning): fork-only tests.
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n as testI18n } from "@/i18n/i18next";
import { AgentStreamView, type AgentStreamViewProps } from "@/agent-stream/view";
import type { ToastApi } from "@/components/toast-host";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { DEFAULT_APP_SETTINGS, type ChatDisplay } from "@/hooks/use-settings";
import {
  reasoningExpansionSettings,
  type ReasoningExpansion,
} from "@/hooks/use-settings/reasoning-expansion";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import type { StreamItem } from "@/types/stream";

void testI18n;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const noopToast: ToastApi = { show: () => () => {}, copied: () => {}, error: () => {} };
const FRAME_STYLE = { width: 760, height: 520 };
const FIRST_REASONING = "Weighing the first turn's options.";
const SECOND_REASONING = "Weighing the second turn's options.";

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(() => {
  vi.stubGlobal("React", React);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient();
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
});

function turn(turnId: string, reasoning: string, second: number): StreamItem[] {
  const timestamp = new Date(`2026-04-20T00:00:${String(second).padStart(2, "0")}.000Z`);
  return [
    { kind: "user_message", id: `${turnId}-prompt`, turnId, text: `Run ${turnId}`, timestamp },
    {
      kind: "thought",
      id: `${turnId}-thought`,
      turnId,
      text: reasoning,
      status: "ready",
      timestamp,
    },
    {
      kind: "assistant_message",
      id: `${turnId}-reply`,
      messageId: `${turnId}-reply`,
      turnId,
      text: `Finished ${turnId}`,
      timestamp,
    },
  ];
}

function props(streamItems: StreamItem[], streamHead: StreamItem[]): AgentStreamViewProps {
  return {
    agentId: "agent-latest-reasoning",
    serverId: "host-a",
    context: { serverId: "host-a", id: "agent-latest-reasoning", status: "idle", cwd: "/repo" },
    streamItems,
    streamHead,
    pendingPermissions: new Map(),
    turnPresentation: { isActive: false, isCancelling: false, startedAt: null, turnId: null },
    isAuthoritativeHistoryReady: true,
  };
}

function render(viewProps: AgentStreamViewProps) {
  const focus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <CoreRegistriesProvider>
            <ToastApiProvider api={noopToast}>
              <PaneFocusProvider value={focus}>
                <View style={FRAME_STYLE}>
                  <AgentStreamView {...viewProps} />
                </View>
                <FloatingPanelPortalHost />
              </PaneFocusProvider>
            </ToastApiProvider>
          </CoreRegistriesProvider>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
}

function storeSettings(reasoningExpansion: ReasoningExpansion, chatDisplay: ChatDisplay) {
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
    ...DEFAULT_APP_SETTINGS,
    ...reasoningExpansionSettings(reasoningExpansion),
    chatDisplay,
  });
}

function shows(text: string): boolean {
  return container.textContent?.includes(text) ?? false;
}

describe("reasoning expansion in the agent stream", () => {
  it.each(["collapseToolCalls", "full"] as const)(
    "collapses an older turn's reasoning on latestTurn when a new turn starts (%s)",
    async (chatDisplay) => {
      storeSettings("latestTurn", chatDisplay);
      const first = turn("turn-1", FIRST_REASONING, 1);
      render(props(first, []));
      await vi.waitFor(() => expect(shows(FIRST_REASONING)).toBe(true));

      const second = turn("turn-2", SECOND_REASONING, 2);
      render(props(first, second));
      await vi.waitFor(() => {
        expect(shows(SECOND_REASONING)).toBe(true);
        expect(shows(FIRST_REASONING)).toBe(false);
      });
    },
  );

  it("keeps every turn's reasoning expanded on always", async () => {
    storeSettings("always", "collapseToolCalls");
    render(props(turn("turn-1", FIRST_REASONING, 1), turn("turn-2", SECOND_REASONING, 2)));
    await vi.waitFor(() => {
      expect(shows(FIRST_REASONING)).toBe(true);
      expect(shows(SECOND_REASONING)).toBe(true);
    });
  });

  it("keeps every turn's reasoning collapsed on never", async () => {
    storeSettings("never", "full");
    render(props(turn("turn-1", FIRST_REASONING, 1), turn("turn-2", SECOND_REASONING, 2)));
    await vi.waitFor(() => expect(shows("Finished turn-2")).toBe(true));
    expect(shows(FIRST_REASONING)).toBe(false);
    expect(shows(SECOND_REASONING)).toBe(false);
  });
});
