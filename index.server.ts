import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  DEFAULT_ANTIGRAVITY_PRO_SETTINGS,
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

  const settingsReady = settingsStore
    .read()
    .then((state) => {
      if (state.status === "ready") cachedSettings = state.values;
    })
    .catch(() => undefined);

  const unsubscribeSettings = settingsStore.subscribe((state) => {
    if (state.status === "ready") cachedSettings = state.values;
  });

  const getSettings = () => cachedSettings;
  const waitForSettings = () => settingsReady;

  const usageController = createSafeAntigravityUsageController({
    getSettings,
    waitForSettings,
  });

  server.registerUsageSource(usageController.registration);

  server.registerProvider(
    createAntigravityProProvider({
      getSettings,
      waitForSettings,
      onTurnCompleted: () => usageController.notifyTurnCompleted(),
    }),
  );

  server.handle(getBrainArtifactsRpc, async ({ agentId }) => {
    return readBrainArtifactsForAgent(agentId);
  });

  server.handle(getBrainSubagentsRpc, async ({ agentId }) => {
    return readBrainSubagentsForAgent(agentId);
  });

  // Only handle built-in `antigravity` here; `antigravity-pro` already triggers `onTurnCompleted` directly.
  server.addHook("agent.turn.after", async ({ agent }) => {
    if (agent.provider === "antigravity") {
      markAntigravityTurnCompleted();
      usageController.notifyTurnCompleted();
    }
  });

  return () => {
    void unsubscribeSettings();
  };
}
