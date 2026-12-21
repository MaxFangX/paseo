// PATCH(steer-delivery): fork-only module.
//
// Steers the agent has not read yet, above the queue track: they reach the agent before anything
// queued, and their transcript rows appear once it reads them. See pending-steers.ts.
import { useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import CornerDownRight from "lucide-react-native/icons/corner-down-right";
import { useAgentQueue } from "@/agent-queue";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { COMPOSER_PADDING_HORIZONTAL } from "@/composer/input/toolbar-rails";
import { ICON_SIZE } from "@/styles/theme";
import { usePendingSteers } from "./pending-steers";

const ThemedCornerDownRight = withUnistyles(CornerDownRight);

export function PendingSteerTrack({
  serverId,
  agentId,
}: {
  serverId: string;
  agentId: string;
}): ReactElement | null {
  const { t } = useTranslation();
  const steers = usePendingSteers(serverId, agentId);
  const { queue } = useAgentQueue(serverId, agentId);
  // A steer the host put back in the queue shows there instead.
  const unread = useMemo(() => {
    const queued = new Set(queue.items.map((item) => item.id));
    return steers.filter((steer) => !queued.has(steer.clientMessageId));
  }, [queue.items, steers]);
  if (unread.length === 0) return null;
  return (
    <View style={styles.track}>
      {unread.map((steer) => (
        <View
          key={steer.clientMessageId}
          style={styles.row}
          accessible
          accessibilityLabel={t("composer.queue.pendingSteerLabel", { text: steer.text })}
        >
          <ThemedCornerDownRight size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
          <Text style={styles.text} numberOfLines={2} ellipsizeMode="tail">
            {steer.text}
          </Text>
          <Text style={styles.status}>{t("composer.queue.pendingSteerStatus")}</Text>
        </View>
      ))}
    </View>
  );
}

// Mirrors the queue track's rows (queue/track.tsx).
const styles = StyleSheet.create((theme) => ({
  track: {
    gap: theme.spacing[2],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: COMPOSER_PADDING_HORIZONTAL,
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  text: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  status: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
