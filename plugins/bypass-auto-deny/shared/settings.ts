import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const bypassAutoDenySettings = defineSettings({
  id: "bypass-auto-deny",
  scope: "host",
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(true),
  }),
});

export type BypassAutoDenySettings = z.infer<typeof bypassAutoDenySettings.schema>;
