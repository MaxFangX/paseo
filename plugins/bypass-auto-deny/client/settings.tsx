import { useCallback, useMemo } from "react";
import { Text } from "react-native";
import { useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { bypassAutoDenySettings } from "../shared/settings.js";

type Ready = Extract<SettingsState<typeof bypassAutoDenySettings.schema>, { status: "ready" }>;

function Controls({ settings }: { settings: Ready }) {
  const changeEnabled = useCallback(
    (enabled: boolean) => void settings.save({ ...settings.values, enabled }, settings.revision),
    [settings],
  );
  return (
    <SettingsCard>
      <SettingsSwitch
        label="Deny tool prompts in Claude's Bypass mode"
        hint="A prompt there comes from a safety check, or from your own ask rules and hooks. The agent is told why and carries on. Questions and plans still wait for you. Off, Claude's own safety checks are approved."
        value={settings.values.enabled}
        disabled={settings.saving}
        onValueChange={changeEnabled}
      />
    </SettingsCard>
  );
}

export function BypassAutoDenyScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(bypassAutoDenySettings);
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  let content = <Text style={style}>Loading settings…</Text>;
  if (settings.status === "ready") content = <Controls settings={settings} />;
  else if (settings.status !== "loading")
    content = (
      <SettingsCard>
        <Text style={style}>{settings.error}</Text>
        <SettingsAction label="Restore the defaults" actionLabel="Reset" onPress={settings.reset} />
      </SettingsCard>
    );
  return <SettingsSection title="Bypass auto-deny">{content}</SettingsSection>;
}
