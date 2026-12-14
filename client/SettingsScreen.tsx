import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsCard,
  SettingsInput,
  SettingsSelect,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { antigravityProSettings, type AntigravityProSettings } from "../shared/contracts";

const REFRESH_OPTIONS = [
  { label: "5 minutes", value: "5" },
  { label: "10 minutes (Recommended)", value: "10" },
  { label: "15 minutes", value: "15" },
  { label: "30 minutes", value: "30" },
  { label: "60 minutes", value: "60" },
] as const;

export function AntigravityProSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(antigravityProSettings);
  const readyValues = settings.status === "ready" ? settings.values : null;
  const readyRevision = settings.status === "ready" ? settings.revision : "";

  const [agyPathDraft, setAgyPathDraft] = useState("");
  const [eagerMcpDraft, setEagerMcpDraft] = useState("");
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRef = useRef<{
    values: AntigravityProSettings | null;
    revision: string;
    save: typeof settings.save;
  }>({ values: readyValues, revision: readyRevision, save: settings.save });

  latestRef.current = {
    values: readyValues,
    revision: readyRevision,
    save: settings.save,
  };

  useEffect(() => {
    if (!readyValues) return;
    setAgyPathDraft(readyValues.agyPath);
    setEagerMcpDraft(readyValues.eagerMcpServers);
  }, [readyValues?.agyPath, readyValues?.eagerMcpServers]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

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

  const scheduleTextSave = (patch: Partial<AntigravityProSettings>) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      const latest = latestRef.current;
      if (!latest.values) return;
      void latest.save({ ...latest.values, ...patch }, latest.revision);
    }, 450);
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        gap: 20,
      }}
    >
      {settings.saveError ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
            Failed to save settings: {settings.saveError}
          </Text>
        </View>
      ) : null}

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
            initialValue={agyPathDraft}
            onChangeText={(text) => {
              setAgyPathDraft(text);
              scheduleTextSave({ agyPath: text.trim() });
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
            initialValue={eagerMcpDraft}
            onChangeText={(text) => {
              setEagerMcpDraft(text);
              scheduleTextSave({ eagerMcpServers: text.trim() });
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
