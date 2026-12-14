import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ArtifactsPanel } from "./client/ArtifactsPanel";
import { AntigravityProSettingsScreen } from "./client/SettingsScreen";
import { SubagentsPanel } from "./client/SubagentsPanel";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addAgentPanel({
      id: "antigravity-artifacts",
      title: "AGY Artifacts",
      icon: "FileText",
      Component: ArtifactsPanel,
    }),
    client.addAgentPanel({
      id: "antigravity-subagents",
      title: "AGY Subagents",
      icon: "Network",
      Component: SubagentsPanel,
    }),
    client.addCommandCenterItem({
      id: "open-antigravity-artifacts",
      title: "Open Antigravity Artifacts",
      icon: "FileText",
      keywords: ["antigravity", "artifact", "plan", "proceed", "agy"],
      context: "agent",
      onSelect({ openPanel }) {
        openPanel("antigravity-artifacts");
      },
    }),
    client.addCommandCenterItem({
      id: "open-antigravity-subagents",
      title: "Open Antigravity Subagents",
      icon: "Network",
      keywords: ["antigravity", "subagents", "swarm", "agy"],
      context: "agent",
      onSelect({ openPanel }) {
        openPanel("antigravity-subagents");
      },
    }),
    client.addSlashCommand({
      name: "artifact",
      description: "Open the Antigravity Artifacts review and approval panel",
      argumentHint: "",
      context: "agent",
      async onSubmit({ openPanel }) {
        openPanel("antigravity-artifacts");
      },
    }),
    client.addSettingsScreen({
      id: "antigravity-pro-settings",
      title: "Antigravity Pro",
      icon: "Sparkles",
      Component: AntigravityProSettingsScreen,
    }),
  ];

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
