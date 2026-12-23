// PATCH(deferred-provider-switch): fork-only module.
//
// Above the input of an agent with a deferred provider switch: what it switches to on its next
// message, or why its switch failed, with a button that clears it. Styled as the staged switch
// banner in composer/index.tsx.
import ArrowRightLeft from "lucide-react-native/icons/arrow-right-left";
import TriangleAlert from "lucide-react-native/icons/triangle-alert";
import { useCallback, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  clearDeferredProviderSwitch,
  describeDeferredProviderSwitch,
  useDeferredProviderSwitch,
} from "@/agent-presentation/deferred-provider-switch";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-context";
import { ICON_SIZE, type Theme } from "@/styles/theme";

const ThemedArrowRightLeft = withUnistyles(ArrowRightLeft);
const ThemedTriangleAlert = withUnistyles(TriangleAlert);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const warningColorMapping = (theme: Theme) => ({ color: theme.colors.statusWarning });

export function DeferredProviderSwitchNotice({
  serverId,
  agentId,
  isAgentRunning,
  providerLabel,
}: {
  serverId: string;
  agentId: string;
  isAgentRunning: boolean;
  providerLabel: (provider: string) => string;
}): ReactElement | null {
  const { t } = useTranslation();
  const toast = useToast();
  const [clearing, setClearing] = useState(false);
  const deferred = useDeferredProviderSwitch(serverId, agentId);
  const clear = useCallback(() => {
    setClearing(true);
    clearDeferredProviderSwitch(serverId, agentId)
      .catch((error: unknown) => {
        toast.error(
          error instanceof Error ? error.message : t("composer.deferredProviderSwitch.clearFailed"),
        );
      })
      .finally(() => setClearing(false));
  }, [agentId, serverId, t, toast]);

  if (!deferred) return null;
  const failed = Boolean(deferred.failure);
  return (
    <View style={styles.banner} testID="deferred-provider-switch-notice">
      <View style={styles.labelRow}>
        {failed ? (
          <ThemedTriangleAlert size={ICON_SIZE.sm} uniProps={warningColorMapping} />
        ) : (
          <ThemedArrowRightLeft size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
        )}
        <Text style={[styles.text, failed && styles.failedText]} numberOfLines={1}>
          {describeDeferredProviderSwitch(deferred, { providerLabel, isAgentRunning })}
        </Text>
      </View>
      <Button
        variant="ghost"
        size="sm"
        loading={clearing}
        onPress={clear}
        testID="clear-deferred-provider-switch"
      >
        {t("composer.deferredProviderSwitch.clear")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  banner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[1.5],
    paddingVertical: theme.spacing[1],
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    gap: theme.spacing[2],
  },
  labelRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
  },
  text: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  failedText: {
    color: theme.colors.statusWarning,
  },
}));
