// PATCH(expand-latest-reasoning): fork-only component.
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SettingsSelect } from "@/components/settings";
import { useAppSettings } from "@/hooks/use-settings";
import {
  REASONING_EXPANSIONS,
  reasoningExpansionSettings,
  type ReasoningExpansion,
} from "@/hooks/use-settings/reasoning-expansion";

/** Takes the place of upstream's "Always expand reasoning" switch. */
export function ReasoningExpansionSelect() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const options = useMemo(
    () =>
      REASONING_EXPANSIONS.map((value) => ({
        value,
        label: t(`settings.general.reasoningExpansion.options.${value}`),
      })),
    [t],
  );
  const changeReasoningExpansion = useCallback(
    (reasoningExpansion: ReasoningExpansion) =>
      void updateSettings(reasoningExpansionSettings(reasoningExpansion)),
    [updateSettings],
  );
  return (
    <SettingsSelect
      label={t("settings.general.reasoningExpansion.label")}
      hint={t("settings.general.reasoningExpansion.description")}
      value={settings.reasoningExpansion}
      options={options}
      onValueChange={changeReasoningExpansion}
    />
  );
}
