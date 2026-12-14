import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const PLUGIN_ID = "paseo-antigravity-pro";
export const PROVIDER_ID = "antigravity-pro";
export const USAGE_SOURCE_ID = "antigravity-pro-usage";

export const AntigravityProSettingsSchema = z.object({
  agyPath: z.string().default(""),
  enableUsageSource: z.boolean().default(true),
  usageRefreshMinutes: z.number().min(5).max(60).default(10),
  defaultSandbox: z.boolean().default(false),
  eagerMcpServers: z.string().default(""),
});

export type AntigravityProSettings = z.infer<typeof AntigravityProSettingsSchema>;

export const DEFAULT_ANTIGRAVITY_PRO_SETTINGS: AntigravityProSettings = {
  agyPath: "",
  enableUsageSource: true,
  usageRefreshMinutes: 10,
  defaultSandbox: false,
  eagerMcpServers: "",
};

export const antigravityProSettings = defineSettings({
  id: "antigravity-pro",
  scope: "host",
  version: 1,
  schema: AntigravityProSettingsSchema,
});

export const BrainArtifactSchema = z.object({
  name: z.string(),
  path: z.string(),
  sizeBytes: z.number(),
  updatedAt: z.string(),
  title: z.string(),
  preview: z.string(),
  content: z.string(),
});

export type BrainArtifact = z.infer<typeof BrainArtifactSchema>;

export const BrainSubagentSchema = z.object({
  conversationId: z.string(),
  role: z.string(),
  typeName: z.string(),
  promptPreview: z.string(),
  status: z.enum(["running", "completed", "unknown"]),
  updatedAt: z.string().nullable(),
  lastOutputPreview: z.string(),
  stepCount: z.number(),
});

export type BrainSubagent = z.infer<typeof BrainSubagentSchema>;

export const BrainInspectionInputSchema = z.object({
  agentId: z.string().min(1),
  workspaceCwd: z.string().optional(),
});

export const getBrainArtifactsRpc = defineRpc({
  name: "antigravity.brain.artifacts",
  input: BrainInspectionInputSchema,
  output: z.object({
    conversationId: z.string().nullable(),
    brainDir: z.string().nullable(),
    artifacts: z.array(BrainArtifactSchema),
  }),
});

export const getBrainSubagentsRpc = defineRpc({
  name: "antigravity.brain.subagents",
  input: BrainInspectionInputSchema,
  output: z.object({
    conversationId: z.string().nullable(),
    subagents: z.array(BrainSubagentSchema),
  }),
});
