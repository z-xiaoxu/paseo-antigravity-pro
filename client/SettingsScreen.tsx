import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsCard,
  SettingsInput,
  SettingsSelect,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { ScrollView, Text, View } from "react-native";
import { antigravityProSettings } from "../shared/contracts";

const REFRESH_OPTIONS = [
  { label: "5 minutes", value: "5" },
  { label: "10 minutes (Recommended)", value: "10" },
  { label: "15 minutes", value: "15" },
  { label: "30 minutes", value: "30" },
  { label: "60 minutes", value: "60" },
] as const;

export function AntigravityProSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(antigravityProSettings);

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status !== "ready") {
    return (
      <View
        style={{
          flex: 1,
          padding: layout.compact ? 16 : 24,
          backgroundColor: theme.colors.surface0,
          justifyContent: "center",
        }}
      >
        <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
          {settings.error}
        </Text>
      </View>
    );
  }

  const current = settings.values;
  const revision = settings.revision;
  const refreshStr = String(current.usageRefreshMinutes || 10);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        gap: 20,
      }}
    >
      <SettingsSection
        title="Antigravity CLI Runtime"
        info={
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            Connects strictly via official agy acp and agy -p /usage without reading OAuth tokens or calling private APIs.
          </Text>
        }
      >
        <SettingsCard>
          <SettingsInput
            label="Custom agy executable path"
            hint="Leave empty to auto-detect from PATH, ~/.local/bin/agy, or Paseo config.json"
            placeholder="/home/user/.local/bin/agy"
            initialValue={current.agyPath}
            onChangeText={(text) => {
              void settings.save({ ...current, agyPath: text.trim() }, revision);
            }}
          />
          <SettingsSwitch
            label="Enable terminal sandbox by default"
            hint="Starts new Antigravity Pro sessions with --sandbox (can be toggled per session in the composer)"
            value={current.defaultSandbox}
            onValueChange={(val) => {
              void settings.save({ ...current, defaultSandbox: val }, revision);
            }}
          />
          <SettingsInput
            label="Eager MCP servers"
            hint="Comma-separated MCP server names to pre-load schemas eagerly instead of lazy call_mcp_tool"
            placeholder="paseo"
            initialValue={current.eagerMcpServers}
            onChangeText={(text) => {
              void settings.save({ ...current, eagerMcpServers: text }, revision);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Safe Dynamic Quota Monitoring"
        info={
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            Refreshes quota dynamically only while Paseo is active or after turns complete, with jittered cooldowns and disk persistence.
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch
            label="Enable Antigravity quota usage source"
            hint="Shows 5-hour and weekly quota windows in Paseo Usage. Disable third-party agy usage plugins to prevent duplicate queries."
            value={current.enableUsageSource}
            onValueChange={(val) => {
              void settings.save({ ...current, enableUsageSource: val }, revision);
            }}
          />
          <SettingsSelect
            label="Active refresh interval"
            hint="Minimum window between automatic quota refreshes (plus 0–90s random jitter; post-turn refresh floor is 5m)"
            value={refreshStr}
            options={REFRESH_OPTIONS}
            onValueChange={(val) => {
              const minutes = Math.max(5, Math.min(60, Number(val) || 10));
              void settings.save({ ...current, usageRefreshMinutes: minutes }, revision);
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
