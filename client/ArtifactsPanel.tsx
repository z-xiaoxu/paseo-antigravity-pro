import {
  type PluginAgentPanelProps,
  useAgent,
  useComposers,
  usePaseo,
  useRpc,
} from "@getpaseo/plugin/client";
import { Icon, Loading, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { PROVIDER_ID, getBrainArtifactsRpc, type BrainArtifact } from "../shared/contracts";

function formatShortTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function ArtifactsPanel({ theme, layout, params }: PluginAgentPanelProps) {
  const targetAgentId = params.agentId;
  const provider = useAgent(targetAgentId, (a) => a.provider);
  const fetchArtifacts = useRpc(getBrainArtifactsRpc);
  const paseo = usePaseo();
  const composers = useComposers({ agentId: targetAgentId });
  const toast = useToast();

  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [feedbackText, setFeedbackText] = useState("");

  useEffect(() => {
    setSelectedName(null);
    setFeedbackText("");
  }, [targetAgentId]);

  const isAntigravity = provider === PROVIDER_ID || provider === "antigravity";

  const query = useQuery({
    queryKey: ["antigravity-brain-artifacts", targetAgentId],
    queryFn: () => fetchArtifacts({ agentId: targetAgentId }),
    enabled: isAntigravity,
    refetchInterval: 4_000,
  });

  const artifacts: BrainArtifact[] = query.data?.artifacts ?? [];
  const selectedArtifact = useMemo(() => {
    if (artifacts.length === 0) return null;
    if (selectedName) {
      const found = artifacts.find((a) => a.name === selectedName);
      if (found) return found;
    }
    return artifacts[0] ?? null;
  }, [artifacts, selectedName]);

  const sendReply = useMutation({
    mutationFn: async (text: string) => {
      await paseo.agents.ref(targetAgentId).send(text);
    },
    onSuccess: () => {
      setFeedbackText("");
      toast.show("Sent response to Antigravity agent", { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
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
          Antigravity Artifacts are available for Antigravity and Antigravity Pro agents.
        </Text>
      </View>
    );
  }

  if (query.isLoading) {
    return <Loading />;
  }

  const accentColor = theme.colors.accent ?? theme.colors.foreground;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Header Bar */}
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
          <Icon name="FileText" size={16} color={theme.colors.foreground} />
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
            Artifacts ({artifacts.length})
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh artifacts"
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

      {artifacts.length === 0 ? (
        <View
          style={{
            flex: 1,
            padding: layout.compact ? 16 : 24,
            justifyContent: "center",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Icon name="Inbox" size={24} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
            No Artifacts yet
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12,
              textAlign: "center",
            }}
          >
            Plans, reports, and Markdown deliverables created in this conversation's brain directory appear here automatically.
          </Text>
        </View>
      ) : (
        <View style={{ flex: 1 }}>
          {/* Artifact Tabs */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{
              maxHeight: 44,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
            contentContainerStyle={{
              paddingHorizontal: 12,
              alignItems: "center",
              gap: 8,
            }}
          >
            {artifacts.map((art) => {
              const isSelected = selectedArtifact?.name === art.name;
              return (
                <Pressable
                  key={art.name}
                  accessibilityRole="tab"
                  accessibilityLabel={art.title}
                  onPress={() => setSelectedName(art.name)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 6,
                    backgroundColor: isSelected ? theme.colors.surface2 : "transparent",
                    borderWidth: 1,
                    borderColor: isSelected ? accentColor : theme.colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: isSelected ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 12,
                      fontWeight: isSelected ? "600" : "400",
                    }}
                  >
                    {art.name} · {formatShortTime(art.updatedAt)}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {/* Artifact Markdown Body */}
          {selectedArtifact && (
            <ScrollView
              style={{ flex: 1 }}
              contentContainerStyle={{
                padding: layout.compact ? 12 : 18,
                gap: 12,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11,
                }}
              >
                {selectedArtifact.path}
              </Text>
              <Markdown>{selectedArtifact.content}</Markdown>
            </ScrollView>
          )}

          {/* Native Proceed & Review Action Footer */}
          {selectedArtifact && (
            <View
              style={{
                padding: layout.compact ? 10 : 14,
                borderTopWidth: 1,
                borderTopColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                gap: 10,
              }}
            >
              <TextInput
                value={feedbackText}
                onChangeText={setFeedbackText}
                placeholder={`Add review notes on ${selectedArtifact.name}...`}
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                style={{
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  minHeight: 40,
                  maxHeight: 96,
                  fontSize: 13,
                }}
              />
              <View
                style={{
                  flexDirection: layout.compact ? "column" : "row",
                  gap: 8,
                  justifyContent: "flex-end",
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Insert feedback into composer"
                  onPress={async () => {
                    const target = composers[0];
                    const note = feedbackText.trim()
                      ? `Regarding [${selectedArtifact.name}](file://${selectedArtifact.path}):\n${feedbackText.trim()}`
                      : `Regarding [${selectedArtifact.name}](file://${selectedArtifact.path}): `;
                    if (target) {
                      target.insertText(note);
                      setFeedbackText("");
                      try {
                        await target.focus();
                      } catch {
                        // Ignore focus errors when composer is hidden or on compact screens.
                      }
                    } else {
                      toast.error("Composer is not mounted for this agent");
                    }
                  }}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderRadius: 7,
                    backgroundColor: theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    alignItems: "center",
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
                    Quote to Composer
                  </Text>
                </Pressable>

                {feedbackText.trim().length > 0 && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Send review feedback"
                    disabled={sendReply.isPending}
                    onPress={() => {
                      sendReply.mutate(
                        `Feedback on [${selectedArtifact.name}](file://${selectedArtifact.path}):\n${feedbackText.trim()}`,
                      );
                    }}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 8,
                      borderRadius: 7,
                      backgroundColor: theme.colors.surface2,
                      borderWidth: 1,
                      borderColor: accentColor,
                      alignItems: "center",
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                      Send Feedback
                    </Text>
                  </Pressable>
                )}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Approve artifact and proceed"
                  disabled={sendReply.isPending}
                  onPress={() => {
                    const extra = feedbackText.trim() ? `\n\nNotes: ${feedbackText.trim()}` : "";
                    sendReply.mutate(
                      `Approved [${selectedArtifact.name}](file://${selectedArtifact.path}). Please proceed.${extra}`,
                    );
                  }}
                  style={{
                    paddingHorizontal: 14,
                    paddingVertical: 8,
                    borderRadius: 7,
                    backgroundColor: accentColor,
                    alignItems: "center",
                  }}
                >
                  <Text style={{ color: theme.colors.surface0, fontSize: 12, fontWeight: "600" }}>
                    Approve & Proceed
                  </Text>
                </Pressable>
              </View>
            </View>
          )}
        </View>
      )}
    </View>
  );
}
