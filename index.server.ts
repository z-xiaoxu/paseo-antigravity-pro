import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  DEFAULT_ANTIGRAVITY_PRO_SETTINGS,
  PROVIDER_ID,
  antigravityProSettings,
  getBrainArtifactsRpc,
  getBrainSubagentsRpc,
  type AntigravityProSettings,
} from "./shared/contracts.js";
import { readBrainArtifactsForAgent, readBrainSubagentsForAgent } from "./server/brain.js";
import { createAntigravityProProvider } from "./server/provider.js";
import { markAntigravityTurnCompleted } from "./server/session-registry.js";
import { createSafeAntigravityUsageController } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  let cachedSettings: AntigravityProSettings = { ...DEFAULT_ANTIGRAVITY_PRO_SETTINGS };
  const settingsStore = server.registerSettings(antigravityProSettings);

  void settingsStore.read().then((state) => {
    if (state.status === "ready") cachedSettings = state.values;
  });

  const unsubscribeSettings = settingsStore.subscribe((state) => {
    if (state.status === "ready") cachedSettings = state.values;
  });

  const getSettings = () => cachedSettings;

  const usageController = createSafeAntigravityUsageController({
    getSettings,
  });

  server.registerUsageSource(usageController.registration);

  server.registerProvider(
    createAntigravityProProvider({
      getSettings,
      onTurnCompleted: () => usageController.notifyTurnCompleted(),
    }),
  );

  server.handle(getBrainArtifactsRpc, async ({ agentId }) => {
    return readBrainArtifactsForAgent(agentId);
  });

  server.handle(getBrainSubagentsRpc, async ({ agentId }) => {
    return readBrainSubagentsForAgent(agentId);
  });

  server.addHook("agent.turn.after", async ({ agent }) => {
    if (agent.provider === PROVIDER_ID || agent.provider === "antigravity") {
      markAntigravityTurnCompleted();
      usageController.notifyTurnCompleted();
    }
  });

  return () => {
    void unsubscribeSettings();
  };
}
