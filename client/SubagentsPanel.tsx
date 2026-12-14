import { type PluginAgentPanelProps, useAgent, useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Pressable, ScrollView, Text, View } from "react-native";
import { PROVIDER_ID, getBrainSubagentsRpc, type BrainSubagent } from "../shared/contracts";

function statusBadgeLabel(status: BrainSubagent["status"]): string {
  switch (status) {
    case "running":
      return "RUNNING";
    case "completed":
      return "DONE";
    default:
      return "PENDING";
  }
}

export function SubagentsPanel({ theme, layout, params }: PluginAgentPanelProps) {
  const targetAgentId = params.agentId;
  const provider = useAgent(targetAgentId, (a) => a.provider);
  const fetchSubagents = useRpc(getBrainSubagentsRpc);

  const isAntigravity = provider === PROVIDER_ID || provider === "antigravity";

  const query = useQuery({
    queryKey: ["antigravity-brain-subagents", targetAgentId],
    queryFn: () => fetchSubagents({ agentId: targetAgentId }),
    enabled: isAntigravity,
    refetchInterval: 4_000,
  });

  if (!isAntigravity) {
    return (
      <View
        style={{
          flex: 1,
          padding: layout.compact ? 16 : 24,
          backgroundColor: theme.colors.surface0,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
          Antigravity Subagents overview is available for Antigravity and Antigravity Pro agents.
        </Text>
      </View>
    );
  }

  if (query.isLoading) {
    return <Loading />;
  }

  const subagents = query.data?.subagents ?? [];
  const runningCount = subagents.filter((s) => s.status === "running").length;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: layout.compact ? 12 : 16,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="Network" size={16} color={theme.colors.foreground} />
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
            Subagents ({subagents.length}
            {runningCount > 0 ? ` · ${runningCount} active` : ""})
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh subagents"
          onPress={() => {
            void query.refetch();
          }}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>Refresh</Text>
        </Pressable>
      </View>

      {subagents.length === 0 ? (
        <View
          style={{
            flex: 1,
            padding: layout.compact ? 16 : 24,
            justifyContent: "center",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Icon name="Bot" size={24} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
            No Subagents spawned yet
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12,
              textAlign: "center",
            }}
          >
            Delegated research, code, and parallel worker subagents invoked during this conversation appear here with live transcript progress.
          </Text>
        </View>
      ) : (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            padding: layout.compact ? 12 : 16,
            gap: 10,
          }}
        >
          {subagents.map((sub) => {
            const isRunning = sub.status === "running";
            return (
              <View
                key={sub.conversationId}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: isRunning
                    ? (theme.colors.accent ?? theme.colors.foreground)
                    : theme.colors.border,
                  gap: 6,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                    <Icon name="Bot" size={14} color={theme.colors.foreground} />
                    <Text
                      style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}
                      numberOfLines={1}
                    >
                      {sub.role}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      ({sub.typeName})
                    </Text>
                  </View>

                  <View
                    style={{
                      paddingHorizontal: 7,
                      paddingVertical: 2,
                      borderRadius: 4,
                      backgroundColor: theme.colors.surface2,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                    }}
                  >
                    <Text
                      style={{
                        color: isRunning
                          ? (theme.colors.accent ?? theme.colors.foreground)
                          : theme.colors.foregroundMuted,
                        fontSize: 10,
                        fontWeight: "600",
                      }}
                    >
                      {statusBadgeLabel(sub.status)} · {sub.stepCount} events
                    </Text>
                  </View>
                </View>

                {sub.promptPreview.length > 0 && (
                  <Text
                    style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
                    numberOfLines={2}
                  >
                    Task: {sub.promptPreview}
                  </Text>
                )}

                <View
                  style={{
                    padding: 8,
                    borderRadius: 6,
                    backgroundColor: theme.colors.surface0,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: 12 }}
                    numberOfLines={3}
                  >
                    {sub.lastOutputPreview}
                  </Text>
                </View>

                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                  ID: {sub.conversationId.slice(0, 8)}
                </Text>
              </View>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}
