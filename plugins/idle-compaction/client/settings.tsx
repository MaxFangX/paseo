import { useCallback, useMemo, useRef, useState } from "react";
import { Text } from "react-native";
import { useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { idleCompactionSettings, type ProviderSettings } from "../shared/settings.js";

type Ready = Extract<SettingsState<typeof idleCompactionSettings.schema>, { status: "ready" }>;

interface ProviderCardProps {
  label: string;
  hint: string;
  minutesHint: string;
  values: ProviderSettings;
  disabled: boolean;
  error: string | null;
  save(values: ProviderSettings): void;
}

function ProviderCard({
  label,
  hint,
  minutesHint,
  values,
  disabled,
  error,
  save,
}: ProviderCardProps) {
  const idleMinutes = useRef(String(values.idleMinutes));
  const thresholdTokens = useRef(String(values.thresholdTokens));
  const changeEnabled = useCallback(
    (enabled: boolean) => save({ ...values, enabled }),
    [save, values],
  );
  const changeIdleMinutes = useCallback((text: string) => {
    idleMinutes.current = text;
  }, []);
  const changeThresholdTokens = useCallback((text: string) => {
    thresholdTokens.current = text;
  }, []);
  // The host validates the numbers and reports a rejected save through saveError.
  const saveNumbers = useCallback(
    () =>
      save({
        ...values,
        idleMinutes: Number(idleMinutes.current),
        thresholdTokens: Number(thresholdTokens.current),
      }),
    [save, values],
  );
  return (
    <SettingsCard>
      <SettingsSwitch
        label={label}
        hint={hint}
        value={values.enabled}
        disabled={disabled}
        onValueChange={changeEnabled}
      />
      <SettingsInput
        label="Minutes after a turn ends"
        hint={minutesHint}
        initialValue={idleMinutes.current}
        disabled={disabled}
        onChangeText={changeIdleMinutes}
      />
      <SettingsInput
        label="Only above this many context tokens"
        initialValue={thresholdTokens.current}
        disabled={disabled}
        error={error}
        onChangeText={changeThresholdTokens}
      />
      <SettingsAction
        label="Idle time and threshold"
        actionLabel="Save"
        disabled={disabled}
        onPress={saveNumbers}
      />
    </SettingsCard>
  );
}

function Controls({ settings }: { settings: Ready }) {
  // The document saves as one, so its error shows on the card that saved last.
  const [savedBy, setSavedBy] = useState<"claude" | "codex">();
  const { codex, ...claude } = settings.values;
  const saveClaude = useCallback(
    (values: ProviderSettings) => {
      setSavedBy("claude");
      void settings.save({ ...settings.values, ...values }, settings.revision);
    },
    [settings],
  );
  const saveCodex = useCallback(
    (values: ProviderSettings) => {
      setSavedBy("codex");
      void settings.save({ ...settings.values, codex: values }, settings.revision);
    },
    [settings],
  );
  return (
    <>
      <SettingsSection title="Claude">
        <ProviderCard
          label="Compact idle Claude agents"
          hint="Before the prompt cache expires, so the next message re-writes a small context"
          minutesHint="Claude's prompt cache lasts 60"
          values={claude}
          disabled={settings.saving}
          error={savedBy === "claude" ? settings.saveError : null}
          save={saveClaude}
        />
      </SettingsSection>
      <SettingsSection title="Codex">
        <ProviderCard
          label="Compact idle Codex agents"
          hint="So the next message starts from a small context"
          minutesHint="Under 60: at 60, Paseo closes an idle agent"
          values={codex}
          disabled={settings.saving}
          error={savedBy === "codex" ? settings.saveError : null}
          save={saveCodex}
        />
      </SettingsSection>
    </>
  );
}

export function IdleCompactionScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(idleCompactionSettings);
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  if (settings.status === "ready") return <Controls settings={settings} />;
  let content = <Text style={style}>Loading settings…</Text>;
  if (settings.status !== "loading")
    content = (
      <SettingsCard>
        <Text style={style}>{settings.error}</Text>
        <SettingsAction label="Restore the defaults" actionLabel="Reset" onPress={settings.reset} />
      </SettingsCard>
    );
  return <SettingsSection title="Idle compaction">{content}</SettingsSection>;
}
