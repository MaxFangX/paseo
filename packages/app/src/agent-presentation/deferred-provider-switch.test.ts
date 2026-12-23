// PATCH(deferred-provider-switch): fork-only module.
import ArrowRightLeft from "lucide-react-native/icons/arrow-right-left";
import { beforeAll, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import type { PanelDescriptor } from "@/panels/panel-registry";
import {
  describeDeferredProviderSwitch,
  withDeferredProviderSwitch,
} from "./deferred-provider-switch";

const SOL = {
  provider: "codex",
  model: "gpt-6.2-sol",
  thinkingOptionId: "xhigh",
  requestedAt: "2026-12-22T00:00:00.000Z",
} as const;
const providerLabel = (provider: string) => (provider === "codex" ? "Codex" : provider);

// The real instance, so a label that names a key nobody added renders as that key and fails.
beforeAll(async () => {
  if (!i18n.isInitialized) await i18n.init();
});

it("names the provider, model and thinking it switches to, and when", () => {
  expect(describeDeferredProviderSwitch(SOL, { providerLabel, isAgentRunning: false })).toBe(
    "Switches to Codex · gpt-6.2-sol · xhigh on the next message",
  );
  expect(
    describeDeferredProviderSwitch(
      { provider: "codex", requestedAt: SOL.requestedAt },
      {
        providerLabel,
        isAgentRunning: true,
      },
    ),
  ).toBe("Switches to Codex on the first message after this turn");
});

it("says why a switch failed", () => {
  const failed = { ...SOL, failure: { message: "codex not installed", at: SOL.requestedAt } };
  expect(describeDeferredProviderSwitch(failed, { providerLabel, isAgentRunning: false })).toBe(
    "Couldn't switch to Codex · gpt-6.2-sol · xhigh: codex not installed",
  );
});

it("marks the tab of an agent with a switch, and only that tab", () => {
  const descriptor = { label: "Fix the build", tooltip: "Fix the build" } as PanelDescriptor;

  expect(withDeferredProviderSwitch(descriptor, null, providerLabel)).toBe(descriptor);
  expect(withDeferredProviderSwitch(descriptor, SOL, providerLabel)).toMatchObject({
    label: "Fix the build",
    icon: ArrowRightLeft,
    tooltip: "Fix the build · Switches to Codex · gpt-6.2-sol · xhigh on the next message",
  });
});
