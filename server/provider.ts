import { createHash } from "node:crypto";
import type { JsonValue } from "./json-types.js";
import { spawnProcess } from "@getpaseo/plugin/server";
import {
  PROVIDER_PROTOCOL_VERSION,
  ProviderEventSchema,
  ProviderInputSchema,
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderCommand,
  type ProviderConfigChanges,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderContent,
  type ProviderEvent,
  type ProviderInput,
  type ProviderMcpServerConfig,
  type ProviderMetric,
  type ProviderMode,
  type ProviderModel,
  type ProviderOptionControl,
  type ProviderPermissionResponse,
  type ProviderPersistence,
  type ProviderPrompt,
  type ProviderRegistration,
  type ProviderSessionConfig,
  type ProviderSessionSummary,
  type ProviderThinkingOption,
  type ProviderTimelineItem,
  type ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  PROVIDER_ID,
  type AntigravityProSettings,
} from "../shared/contracts.js";
import { AgyAcpRpcProcess } from "./acp-rpc.js";
import {
  MIN_AGY_VERSION,
  MIN_AGY_VERSION_LABEL,
  describeSignIn,
  getBinaryFingerprint,
  isVersionAtLeast,
  parseSemverTriplet,
  readAgyVersion,
  resolveAgyRuntime,
  resolveDefaultAgyCommandSync,
} from "./agy-binary.js";
import {
  buildElicitationResponseContent,
  parseElicitationFormRequest,
  type ParsedElicitationForm,
} from "./elicitation.js";
import { TurnFileSnapshotStore } from "./file-snapshots.js";
import {
  markAntigravityTurnCompleted,
  trackNativeAntigravitySession,
  untrackNativeAntigravitySession,
} from "./session-registry.js";
import {
  mapAntigravityToolCall,
  type RawAcpToolSnapshot,
} from "./tool-mapper.js";

const OFFERED_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.configure",
  "session.launch_wrap",
  "session.list",
  "session.metrics",
  "session.persistence",
  "session.revert.conversation",
  "session.revert.files",
  "session.revert.both",
  "permission",
  "request.cancel",
] as const;

const BUILTIN_SLASH_COMMANDS = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
]);

const FULL_ACCESS_MODE: ProviderMode = {
  id: "full-access",
  label: "Full access",
  description: "Approve tool requests without asking.",
  icon: "ShieldOff",
  colorTier: "dangerous",
  isUnattended: true,
};

const COMPOSER_CONTROLS: readonly ProviderOptionControl[] = [
  {
    type: "toggle",
    key: "sandbox",
    label: "Sandbox",
    description: "Run terminal commands inside Antigravity CLI sandbox (--sandbox)",
    icon: "Shield",
    defaultValue: false,
  },
  {
    type: "toggle",
    key: "eager_mcp",
    label: "Eager MCP",
    description: "Load MCP tool schemas eagerly instead of lazy call_mcp_tool discovery",
    icon: "Zap",
    defaultValue: false,
  },
];

const PersistenceDataSchema = z.object({
  sessionId: z.string().min(1).optional(),
  conversationId: z.string().min(1).optional(),
});

const RevertTokenSchema = z.object({
  turnIndex: z.number().int().positive(),
  forkAfterMessageId: z.string().nullable(),
});

interface AcpSelectOption {
  value: string;
  name: string;
  description?: string;
}

interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue?: string | boolean;
  options?: AcpSelectOption[];
}

interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

type PendingPermission =
  | {
      kind: "tool_permission";
      turnId?: string;
      callId: string;
      options: AcpPermissionOption[];
      resolve: (result: unknown) => void;
    }
  | {
      kind: "elicitation";
      turnId?: string;
      callId?: string;
      form: ParsedElicitationForm;
      resolve: (result: unknown) => void;
    };

interface ActiveTurnState {
  turnId: string;
  cancelling: boolean;
  wirePromptsInFlight: number;
  lastStopReason: string;
  lastError: Error | null;
  settled: Promise<void>;
  resolveSettled: () => void;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

function decodeSavedSessionId(persistence?: ProviderPersistence): string | null {
  if (!persistence) return null;
  const parsed = PersistenceDataSchema.safeParse(persistence.data);
  if (!parsed.success) return null;
  return parsed.data.sessionId ?? parsed.data.conversationId ?? null;
}

function encodePersistence(nativeSessionId: string): ProviderPersistence {
  return {
    version: 1,
    data: { sessionId: nativeSessionId },
  };
}

function normalizeAcpMcpServers(
  servers: Readonly<Record<string, ProviderMcpServerConfig>>,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const [name, cfg] of Object.entries(servers)) {
    if (cfg.type === "stdio") {
      out.push({
        name,
        command: cfg.command,
        args: cfg.args ?? [],
        env: Object.entries(cfg.env ?? {}).map(([k, v]) => ({ name: k, value: v })),
      });
    } else {
      out.push({
        type: cfg.type,
        name,
        url: cfg.url,
        headers: Object.entries(cfg.headers ?? {}).map(([k, v]) => ({ name: k, value: v })),
      });
    }
  }
  return out;
}

function parsePromptBlocks(prompt: ProviderPrompt): {
  blocks: Array<Record<string, unknown>>;
  echoText: string;
} {
  if (prompt.input.type === "command") {
    const cmdText = prompt.input.arguments.trim()
      ? `/${prompt.input.name} ${prompt.input.arguments.trim()}`
      : `/${prompt.input.name}`;
    return {
      blocks: [{ type: "text", text: cmdText }],
      echoText: cmdText,
    };
  }

  const blocks: Array<Record<string, unknown>> = [];
  const textParts: string[] = [];

  for (const part of prompt.input.content) {
    const block = contentPartToAcp(part);
    if (block) blocks.push(block);
    if (part.type === "text") {
      textParts.push(part.text);
    } else if (part.type === "uploaded_file") {
      textParts.push(`[file: ${part.fileName}]`);
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" });
  }
  return {
    blocks,
    echoText: textParts.join("\n"),
  };
}

function contentPartToAcp(part: ProviderContent): Record<string, unknown> | null {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image":
      return { type: "image", data: part.data, mimeType: part.mimeType };
    case "uploaded_file":
      return {
        type: "resource_link",
        uri: `file://${part.path}`,
        name: part.fileName,
        mimeType: part.mimeType,
      };
    case "review": {
      const reviewLines = part.comments.map(
        (c) => `- ${c.filePath}:${c.lineNumber} (${c.side}): ${c.body}`,
      );
      return {
        type: "text",
        text: `Code review comments (${part.mode}):\n${reviewLines.join("\n")}`,
      };
    }
    case "github_pr":
    case "forge_change_request":
      return {
        type: "text",
        text: `[PR #${part.number}: ${part.title}](${part.url})\n${part.body ?? ""}`.trim(),
      };
    case "github_issue":
    case "forge_issue":
      return {
        type: "text",
        text: `[Issue #${part.number}: ${part.title}](${part.url})\n${part.body ?? ""}`.trim(),
      };
    default:
      return null;
  }
}

function parseConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOption[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || typeof rec.name !== "string") continue;
    const options: AcpSelectOption[] = [];
    if (Array.isArray(rec.options)) {
      for (const opt of rec.options) {
        if (typeof opt === "object" && opt !== null) {
          const o = opt as Record<string, unknown>;
          if (typeof o.value === "string" && typeof o.name === "string") {
            options.push({
              value: o.value,
              name: o.name,
              description: typeof o.description === "string" ? o.description : undefined,
            });
          }
        }
      }
    }
    out.push({
      id: rec.id,
      name: rec.name,
      category: typeof rec.category === "string" ? rec.category : undefined,
      type: typeof rec.type === "string" ? rec.type : "select",
      currentValue:
        typeof rec.currentValue === "string" || typeof rec.currentValue === "boolean"
          ? rec.currentValue
          : undefined,
      options,
    });
  }
  return out;
}

function deriveStateFromConfigOptions(
  configOptions: readonly AcpConfigOption[],
  autoAccept: boolean,
  providerOptions: Readonly<Record<string, JsonValue>>,
): ProviderConfigState {
  const modelOpt = configOptions.find((o) => o.category === "model" || o.id === "model");
  const thoughtOpt = configOptions.find((o) => o.category === "thought_level" || o.id === "thought_level");
  const modeOpt = configOptions.find((o) => o.category === "mode" || o.id === "mode");

  const thinkingOptions: ProviderThinkingOption[] = (thoughtOpt?.options ?? []).map((o) => ({
    id: o.value,
    label: o.name,
    description: o.description,
    isDefault: thoughtOpt?.currentValue === o.value,
  }));

  const models: ProviderModel[] = (modelOpt?.options ?? []).map((o) => ({
    id: o.value,
    label: o.name,
    description: o.description,
    isDefault: modelOpt?.currentValue === o.value,
  }));

  const nativeModes: ProviderMode[] = (modeOpt?.options ?? []).map((o) => ({
    id: o.value,
    label: o.name,
    description: o.description,
  }));

  const modes: ProviderMode[] = [...nativeModes, FULL_ACCESS_MODE];
  const currentNativeMode = typeof modeOpt?.currentValue === "string" ? modeOpt.currentValue : "default";

  return {
    model: typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : undefined,
    thinkingOption: typeof thoughtOpt?.currentValue === "string" ? thoughtOpt.currentValue : undefined,
    mode: autoAccept ? FULL_ACCESS_MODE.id : currentNativeMode,
    models,
    modes,
    thinkingOptions,
    controls: COMPOSER_CONTROLS,
    providerOptions,
  };
}

class AntigravitySessionRuntime {
  private rpc: AgyAcpRpcProcess | null = null;
  private nativeSessionId: string | null = null;
  private configOptions: AcpConfigOption[] = [];
  private autoAccept = false;
  private sandboxEnabled = false;
  private eagerMcpEnabled = false;
  private tierLabel: string | null = null;
  private lastUsage: ProviderUsage = {};
  private lastTurnTokens: { input?: number; output?: number } = {};
  private replayMode: "replay" | "skip" | null = null;
  private lastReplayEventAt = 0;

  // Timeline & Rewind tracking
  private userTurnIndex = 0;
  private lastStepMessageId: string | null = null;
  private activeReplayedUserChunkKey: string | null = null;
  private readonly chunkTexts = new Map<string, string>();
  private readonly fallbackChunkIds = new Map<string, string>();
  private chunkSeq = 0;
  private readonly toolSnapshots = new Map<string, RawAcpToolSnapshot>();
  private readonly fileSnapshots = new TurnFileSnapshotStore();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private permissionSeq = 0;
  private activeTurn: ActiveTurnState | null = null;
  private mcpServerNames: string[] = [];
  private acpMcpServers: Array<Record<string, unknown>> = [];
  private sessionConfig!: ProviderSessionConfig;
  private initialCommandsWaiter: (() => void) | null = null;
  private receivedInitialCommands = false;
  private closed = false;
  private runtimeFailed = false;
  private lastMetricsPublished = false;

  constructor(
    private readonly boundarySessionId: string,
    private readonly clientInfo: { name: string; title?: string; version: string },
    private readonly getSettings: () => AntigravityProSettings,
    private readonly launchOverride: Parameters<typeof resolveAgyRuntime>[0]["launch"],
    private readonly emit: (event: ProviderEvent) => void,
    private readonly onTurnDone?: () => void,
  ) {}

  async open(input: Extract<ProviderInput, { type: "session.open" }>, capabilities: readonly string[]): Promise<void> {
    this.sessionConfig = input.config;
    const settings = this.getSettings();
    const rawOpts = input.config.providerOptions ?? input.config.settings ?? {};
    this.sandboxEnabled =
      typeof rawOpts.sandbox === "boolean" ? rawOpts.sandbox : settings.defaultSandbox;
    this.eagerMcpEnabled =
      typeof rawOpts.eager_mcp === "boolean" ? rawOpts.eager_mcp : false;

    this.mcpServerNames = Object.keys(input.config.mcpServers ?? {});
    this.acpMcpServers = normalizeAcpMcpServers(input.config.mcpServers ?? {});

    await this.spawnAndInitialize(input.config);

    try {
      const savedNativeId = decodeSavedSessionId(input.persistence);
      const meta = this.buildAntigravitySessionMeta(input.config.systemPrompt, settings);

      let sessionResp: Record<string, unknown>;
      if (savedNativeId) {
        this.nativeSessionId = savedNativeId;
        this.replayMode = input.history === "replay" ? "replay" : "skip";
        this.lastReplayEventAt = performance.now();
        sessionResp = await this.rpc!.request<Record<string, unknown>>("session/load", {
          sessionId: savedNativeId,
          cwd: input.config.cwd,
          mcpServers: this.acpMcpServers,
          ...(meta ? { _meta: meta } : {}),
        });
        await this.rpc!.drainNotifications();
        if (this.replayMode === "replay") {
          await this.waitForReplayQuietPeriod(220);
        }
        this.replayMode = null;
      } else {
        sessionResp = await this.rpc!.request<Record<string, unknown>>("session/new", {
          cwd: input.config.cwd,
          mcpServers: this.acpMcpServers,
          ...(meta ? { _meta: meta } : {}),
        });
        this.nativeSessionId = String(sessionResp.sessionId);
      }

      this.configOptions = parseConfigOptions(sessionResp.configOptions);
      this.extractTierMetadata(sessionResp._meta);
      trackNativeAntigravitySession(this.boundarySessionId, this.nativeSessionId, input.config.cwd);

      await this.applyInitialSessionConfig(input.config);
    } catch (err) {
      this.replayMode = null;
      await this.rpc?.close().catch(() => undefined);
      this.rpc = null;
      throw err;
    }

    this.emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: this.boundarySessionId,
      capabilities,
      restoration: "core",
      persistence: encodePersistence(this.nativeSessionId),
      title: input.config.title,
      cwd: input.config.cwd,
    });

    this.publishConfigState();
    this.publishSessionMetrics();
    await this.waitForInitialCommands(1500);

    this.emit({
      type: "session.ready",
      requestId: input.requestId,
      sessionId: this.boundarySessionId,
    });
  }

  async configure(changes: ProviderConfigChanges): Promise<void> {
    const settings = this.getSettings();
    let needsProcessRestart = false;
    const prevSandbox = this.sandboxEnabled;
    const prevEagerMcp = this.eagerMcpEnabled;
    const nextProviderOpts = { ...(changes.providerOptions ?? changes.settings ?? {}) };

    if ("sandbox" in nextProviderOpts) {
      const nextSandbox =
        nextProviderOpts.sandbox === null
          ? settings.defaultSandbox
          : typeof nextProviderOpts.sandbox === "boolean"
            ? nextProviderOpts.sandbox
            : this.sandboxEnabled;
      if (nextSandbox !== this.sandboxEnabled) {
        if (this.activeTurn) {
          throw new Error("Finish or stop the current turn before toggling Sandbox.");
        }
        this.sandboxEnabled = nextSandbox;
        needsProcessRestart = true;
      }
    }
    if ("eager_mcp" in nextProviderOpts) {
      const nextEagerMcp =
        nextProviderOpts.eager_mcp === null
          ? false
          : typeof nextProviderOpts.eager_mcp === "boolean"
            ? nextProviderOpts.eager_mcp
            : this.eagerMcpEnabled;
      if (nextEagerMcp !== this.eagerMcpEnabled) {
        if (this.activeTurn) {
          throw new Error("Finish or stop the current turn before toggling Eager MCP.");
        }
        this.eagerMcpEnabled = nextEagerMcp;
        needsProcessRestart = true;
      }
    }

    if (needsProcessRestart && this.nativeSessionId) {
      try {
        await this.restartBackendKeepingSession();
      } catch (err) {
        this.sandboxEnabled = prevSandbox;
        this.eagerMcpEnabled = prevEagerMcp;
        throw err;
      }
    }

    if (changes.model !== undefined && changes.model !== null) {
      await this.applyModelChange(changes.model);
    }
    if (changes.mode !== undefined && changes.mode !== null) {
      await this.applyModeChange(changes.mode);
    }
    if (changes.thinkingOption !== undefined && changes.thinkingOption !== null) {
      await this.setNativeConfigOption("thought_level", changes.thinkingOption);
    }

    this.publishConfigState();
    this.publishSessionMetrics();
  }

  async prompt(input: Extract<ProviderInput, { type: "session.prompt" }>): Promise<void> {
    if (this.closed || !this.rpc || !this.rpc.isUsable() || !this.nativeSessionId) {
      throw new Error("Antigravity session is not open");
    }

    const { blocks, echoText } = parsePromptBlocks(input.prompt);

    // Live Turn Steering (`agy 1.5.0+` supports steering a running turn via `session/prompt`)
    if (input.prompt.delivery === "steer") {
      if (!this.activeTurn || this.activeTurn.cancelling) {
        this.emit({
          type: "session.prompt_result",
          sessionId: this.boundarySessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "failed", error: { message: "No active turn to steer" } },
        });
        return;
      }
      const steerTurn = this.activeTurn;
      if (input.prompt.clearPendingPermissions) {
        this.cancelPendingPermissions();
      }
      this.fallbackChunkIds.clear();
      this.emit({
        type: "timeline.item",
        sessionId: this.boundarySessionId,
        item: {
          type: "user_message",
          id: input.prompt.clientMessageId,
          text: echoText,
          clientMessageId: input.prompt.clientMessageId,
        },
      });
      this.emit({
        type: "session.prompt_result",
        sessionId: this.boundarySessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "steer", turnId: steerTurn.turnId },
      });
      steerTurn.wirePromptsInFlight += 1;
      this.trackWirePrompt(steerTurn, blocks);
      return;
    }

    const active = this.activeTurn;
    if (active) {
      await this.interrupt();
      await active.settled;
    }

    this.replayMode = null;
    this.fallbackChunkIds.clear();
    this.lastTurnTokens = {};

    const turnIndex = ++this.userTurnIndex;
    const forkAfterMessageId = this.lastStepMessageId;
    const turnId = `agy:${input.prompt.clientMessageId}`;

    this.emit({
      type: "timeline.item",
      sessionId: this.boundarySessionId,
      item: {
        type: "user_message",
        id: input.prompt.clientMessageId,
        messageId: input.prompt.clientMessageId,
        text: echoText,
        clientMessageId: input.prompt.clientMessageId,
        revertToken: {
          turnIndex,
          forkAfterMessageId,
        },
      },
    });

    this.emit({
      type: "session.prompt_result",
      sessionId: this.boundarySessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: { type: "turn", turnId },
    });

    this.emit({
      type: "session.turn",
      sessionId: this.boundarySessionId,
      turnId,
      state: "started",
    });

    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const activeTurn: ActiveTurnState = {
      turnId,
      cancelling: false,
      wirePromptsInFlight: 1,
      lastStopReason: "end_turn",
      lastError: null,
      settled,
      resolveSettled,
    };

    this.activeTurn = activeTurn;
    this.trackWirePrompt(activeTurn, blocks);
  }

  private trackWirePrompt(activeTurn: ActiveTurnState, blocks: Array<Record<string, unknown>>): void {
    const rpc = this.rpc;
    const nativeSessionId = this.nativeSessionId;
    if (!rpc || !nativeSessionId) {
      activeTurn.lastError = new Error("Antigravity session is not open");
      activeTurn.wirePromptsInFlight -= 1;
      if (activeTurn.wirePromptsInFlight === 0) {
        this.finalizeTurn(activeTurn);
      }
      return;
    }

    void rpc
      .request<Record<string, unknown>>("session/prompt", {
        sessionId: nativeSessionId,
        prompt: blocks,
      })
      .then(
        async (resp) => {
          await rpc.drainNotifications();
          if (resp && typeof resp.usage === "object" && resp.usage !== null) {
            const u = resp.usage as Record<string, unknown>;
            const inTok = typeof u.inputTokens === "number" ? u.inputTokens : undefined;
            const outTok = typeof u.outputTokens === "number" ? u.outputTokens : undefined;
            const cachedTok = typeof u.cachedReadTokens === "number" ? u.cachedReadTokens : undefined;
            if (inTok !== undefined) this.lastTurnTokens.input = inTok;
            if (outTok !== undefined) this.lastTurnTokens.output = outTok;
            this.lastUsage = {
              ...this.lastUsage,
              ...(inTok !== undefined ? { inputTokens: inTok } : {}),
              ...(outTok !== undefined ? { outputTokens: outTok } : {}),
              ...(cachedTok !== undefined ? { cachedInputTokens: cachedTok } : {}),
            };
            this.emit({
              type: "session.usage",
              sessionId: this.boundarySessionId,
              turnId: activeTurn.turnId,
              usage: this.lastUsage,
            });
          }

          const stopReason = typeof resp?.stopReason === "string" ? resp.stopReason : "end_turn";
          if (stopReason !== "cancelled" || activeTurn.cancelling) {
            activeTurn.lastStopReason = stopReason;
          }
        },
        async (err) => {
          await rpc.drainNotifications();
          activeTurn.lastError = err instanceof Error ? err : new Error(String(err));
        },
      )
      .finally(() => {
        activeTurn.wirePromptsInFlight -= 1;
        if (activeTurn.wirePromptsInFlight === 0) {
          this.finalizeTurn(activeTurn);
        }
      });
  }

  private finalizeTurn(activeTurn: ActiveTurnState): void {
    if (this.activeTurn?.turnId === activeTurn.turnId) {
      this.activeTurn = null;
    }
    if (this.closed || this.runtimeFailed) {
      activeTurn.resolveSettled();
      return;
    }

    if (activeTurn.lastError) {
      this.closeDanglingToolItems(activeTurn.cancelling ? "canceled" : "failed");
      this.emit({
        type: "session.turn",
        sessionId: this.boundarySessionId,
        turnId: activeTurn.turnId,
        state: activeTurn.cancelling ? "canceled" : "failed",
        error: { message: activeTurn.lastError.message },
      });
      activeTurn.resolveSettled();
      return;
    }

    const finalState =
      activeTurn.cancelling || activeTurn.lastStopReason === "cancelled" ? "canceled" : "completed";
    this.closeDanglingToolItems(finalState);

    const turnMetrics = this.buildTurnFooterMetrics();
    this.emit({
      type: "session.turn",
      sessionId: this.boundarySessionId,
      turnId: activeTurn.turnId,
      state: finalState,
      ...(finalState === "completed" && turnMetrics.length > 0 ? { metrics: turnMetrics } : {}),
    });
    this.publishSessionMetrics();
    if (finalState === "completed") {
      markAntigravityTurnCompleted();
      this.onTurnDone?.();
    }
    activeTurn.resolveSettled();
  }

  async interrupt(): Promise<void> {
    if (!this.rpc || !this.nativeSessionId) return;
    if (this.activeTurn) {
      this.activeTurn.cancelling = true;
    }
    // ACP `session/cancel` is a JSON-RPC notification (no response); cancel pending permissions immediately.
    this.rpc.notify("session/cancel", { sessionId: this.nativeSessionId });
    this.cancelPendingPermissions();
  }

  respondToPermission(permissionId: string, response: ProviderPermissionResponse): void {
    const pending = this.pendingPermissions.get(permissionId);
    if (!pending) return;
    this.pendingPermissions.delete(permissionId);

    if (pending.kind === "elicitation") {
      pending.resolve(buildElicitationResponseContent(pending.form, response));
      this.emit({
        type: "session.permission_resolved",
        sessionId: this.boundarySessionId,
        permissionId,
      });
      return;
    }

    let selected: AcpPermissionOption | undefined;
    if (response.selectedActionId) {
      selected = pending.options.find((o) => o.optionId === response.selectedActionId);
    } else if (response.behavior === "allow") {
      selected =
        pending.options.find((o) => o.kind === "allow_once") ??
        pending.options.find((o) => o.kind.startsWith("allow"));
    } else {
      selected =
        pending.options.find((o) => o.kind === "reject_once") ??
        pending.options.find((o) => !o.kind.startsWith("allow"));
    }

    pending.resolve({
      outcome: selected
        ? { outcome: "selected", optionId: selected.optionId }
        : { outcome: "cancelled" },
    });

    this.emit({
      type: "session.permission_resolved",
      sessionId: this.boundarySessionId,
      permissionId,
    });
  }

  async revert(input: Extract<ProviderInput, { type: "session.revert" }>): Promise<void> {
    if (!this.rpc || !this.rpc.isUsable() || !this.nativeSessionId) {
      throw new Error("Antigravity session is not ready for rewind");
    }
    const token = RevertTokenSchema.parse(input.token);

    const active = this.activeTurn;
    if (active) {
      await this.interrupt();
      await active.settled;
    }

    // 1. Revert conversation FIRST via `session/fork` so workspace files are never mutated if fork fails.
    if (input.scope === "conversation" || input.scope === "both") {
      if (token.forkAfterMessageId === null && token.turnIndex > 1) {
        throw new Error(
          "Cannot rewind conversation to this turn because no prior Antigravity step messageId was recorded (requires agy 1.5.28+).",
        );
      }

      const currentDerived = deriveStateFromConfigOptions(this.configOptions, this.autoAccept, {});
      const settings = this.getSettings();
      const baseMeta = this.buildAntigravitySessionMeta(this.sessionConfig.systemPrompt, settings) ?? {};
      let nextNativeId: string;
      let nextResp: Record<string, unknown>;

      if (token.forkAfterMessageId === null) {
        nextResp = await this.rpc.request<Record<string, unknown>>("session/new", {
          cwd: this.sessionConfig.cwd,
          mcpServers: this.acpMcpServers,
          ...(Object.keys(baseMeta).length > 0 ? { _meta: baseMeta } : {}),
        });
        nextNativeId = String(nextResp.sessionId);
      } else {
        nextResp = await this.rpc.request<Record<string, unknown>>("session/fork", {
          sessionId: this.nativeSessionId,
          cwd: this.sessionConfig.cwd,
          mcpServers: this.acpMcpServers,
          _meta: {
            ...baseMeta,
            jetbrains: {
              air: {
                fork: {
                  messageId: token.forkAfterMessageId,
                },
              },
            },
          },
        });
        nextNativeId = String(nextResp.sessionId);
      }

      const oldNativeId = this.nativeSessionId;
      this.nativeSessionId = nextNativeId;
      this.configOptions = parseConfigOptions(nextResp.configOptions);
      this.userTurnIndex = Math.max(0, token.turnIndex - 1);
      this.lastStepMessageId = token.forkAfterMessageId;
      this.chunkTexts.clear();
      this.fallbackChunkIds.clear();
      this.toolSnapshots.clear();
      trackNativeAntigravitySession(this.boundarySessionId, nextNativeId, this.sessionConfig.cwd);

      await this.applyInitialSessionConfig({
        ...this.sessionConfig,
        model: currentDerived.model ?? this.sessionConfig.model,
        mode: currentDerived.mode ?? this.sessionConfig.mode,
        thinkingOption: currentDerived.thinkingOption ?? this.sessionConfig.thinkingOption,
      });

      await this.rpc.request("session/close", { sessionId: oldNativeId }, 1500).catch(() => undefined);

      // Update persistence before completing request so Paseo's replay cycle loads the forked session!
      this.emit({
        type: "session.persistence",
        sessionId: this.boundarySessionId,
        persistence: encodePersistence(nextNativeId),
      });
      this.publishConfigState();
    }

    // 2. Revert workspace files if requested (`files` or `both`)
    if (input.scope === "files" || input.scope === "both") {
      const restored = await this.fileSnapshots.restoreFromTurn(token.turnIndex);
      if (input.scope === "files" && restored.length > 0) {
        this.emit({
          type: "session.notice",
          sessionId: this.boundarySessionId,
          notice: {
            id: `rewind-files-${Date.now()}`,
            severity: "info",
            title: `Reverted ${restored.length} modified file(s)`,
          },
        });
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    untrackNativeAntigravitySession(this.boundarySessionId);
    this.cancelPendingPermissions();
    this.fileSnapshots.clear();
    if (this.rpc && this.nativeSessionId) {
      await this.rpc.request("session/close", { sessionId: this.nativeSessionId }, 1000).catch(() => undefined);
    }
    await this.rpc?.close();
    this.rpc = null;
  }

  private async spawnAndInitialize(config: ProviderSessionConfig): Promise<void> {
    const settings = this.getSettings();
    const resolved = await resolveAgyRuntime({
      launch: this.launchOverride,
      preferredPath: settings.agyPath,
      extraEnv: config.env,
    });
    if (this.closed) {
      throw new Error("Antigravity session closed before launch");
    }

    const args = [...resolved.prefixArgs, "acp"];
    if (this.sandboxEnabled) {
      args.push("--sandbox");
    }

    const command = config.wrap ? config.wrap[0] : resolved.binary;
    const finalArgs = config.wrap
      ? [...config.wrap.slice(1), resolved.binary, ...args]
      : args;

    this.runtimeFailed = false;
    this.rpc = AgyAcpRpcProcess.spawn({
      command,
      args: finalArgs,
      cwd: config.cwd,
      env: resolved.env,
      handlers: {
        onNotification: (method, params) => this.handleNotification(method, params),
        onRequest: (method, params) => this.handleServerRequest(method, params),
        onClose: (err) => {
          if (this.closed) return;
          this.runtimeFailed = true;
          this.rpc = null;
          this.cancelPendingPermissions();
          this.emit({
            type: "session.runtime_failed",
            sessionId: this.boundarySessionId,
            error: { message: err?.message ?? "agy acp terminated unexpectedly" },
          });
        },
      },
    });

    try {
      await this.rpc.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            elicitation: {
              form: {},
            },
          },
          clientInfo: this.clientInfo,
        },
        15_000,
      );
    } catch (err) {
      await this.rpc.close().catch(() => undefined);
      this.rpc = null;
      throw err;
    }
  }

  private async restartBackendKeepingSession(): Promise<void> {
    const savedId = this.nativeSessionId;
    if (!savedId) return;
    const currentDerived = deriveStateFromConfigOptions(this.configOptions, this.autoAccept, {});
    const prevRpc = this.rpc;
    this.rpc = null;
    if (prevRpc) {
      await prevRpc.request("session/close", { sessionId: savedId }, 1000).catch(() => undefined);
      await prevRpc.close();
    }

    await this.spawnAndInitialize(this.sessionConfig);
    const settings = this.getSettings();
    const meta = this.buildAntigravitySessionMeta(this.sessionConfig.systemPrompt, settings);
    this.replayMode = "skip";
    try {
      const resp = await this.rpc!.request<Record<string, unknown>>("session/load", {
        sessionId: savedId,
        cwd: this.sessionConfig.cwd,
        mcpServers: this.acpMcpServers,
        ...(meta ? { _meta: meta } : {}),
      });
      await this.rpc!.drainNotifications();
      this.configOptions = parseConfigOptions(resp.configOptions);
      await this.applyInitialSessionConfig({
        ...this.sessionConfig,
        model: currentDerived.model ?? this.sessionConfig.model,
        mode: currentDerived.mode ?? this.sessionConfig.mode,
        thinkingOption: currentDerived.thinkingOption ?? this.sessionConfig.thinkingOption,
      });
    } catch (err) {
      const nextRpc = this.rpc as AgyAcpRpcProcess | null;
      await nextRpc?.close().catch(() => undefined);
      this.rpc = null;
      throw err;
    } finally {
      this.replayMode = null;
    }
  }

  private buildAntigravitySessionMeta(
    systemPrompt: string | undefined,
    settings: AntigravityProSettings,
  ): Record<string, unknown> | undefined {
    const agyMeta: Record<string, unknown> = {};
    if (systemPrompt?.trim()) {
      agyMeta.systemPrompt = { append: systemPrompt };
    }
    if (this.eagerMcpEnabled) {
      agyMeta.forceAllToolsEager = true;
    } else if (settings.eagerMcpServers.trim()) {
      const list = settings.eagerMcpServers
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (list.length > 0) agyMeta.eagerMcpServers = list;
    }
    return Object.keys(agyMeta).length > 0 ? { antigravity: agyMeta } : undefined;
  }

  private extractTierMetadata(meta: unknown): void {
    if (typeof meta !== "object" || meta === null) return;
    const agy = (meta as Record<string, unknown>).antigravity;
    if (typeof agy !== "object" || agy === null) return;
    const tier = (agy as Record<string, unknown>).tier;
    if (typeof tier === "object" && tier !== null) {
      const name = (tier as Record<string, unknown>).name;
      if (typeof name === "string" && name.trim()) {
        this.tierLabel = name.trim();
      }
    }
  }

  private async applyInitialSessionConfig(config: ProviderSessionConfig): Promise<void> {
    if (config.model) {
      await this.applyModelChange(config.model);
    }
    const desiredMode = config.mode ?? "auto";
    await this.applyModeChange(desiredMode).catch(() => undefined);
    if (config.thinkingOption) {
      await this.setNativeConfigOption("thought_level", config.thinkingOption).catch(() => undefined);
    }
  }

  private async applyModelChange(modelValue: string): Promise<void> {
    const modelOpt = this.configOptions.find((o) => o.category === "model" || o.id === "model");
    const available = new Set((modelOpt?.options ?? []).map((o) => o.value));

    // Handle legacy `<model>-<effort>` IDs seamlessly
    const legacyMatch = /^(.*)-(xhigh|high|medium|low|minimal)$/.exec(modelValue);
    if (!available.has(modelValue) && legacyMatch && available.has(legacyMatch[1]!)) {
      await this.setNativeConfigOption("model", legacyMatch[1]!);
      await this.setNativeConfigOption("thought_level", legacyMatch[2]!).catch(() => undefined);
      return;
    }

    if (available.size === 0 || available.has(modelValue)) {
      await this.setNativeConfigOption("model", modelValue);
    }
  }

  private async applyModeChange(modeId: string): Promise<void> {
    if (modeId === FULL_ACCESS_MODE.id) {
      this.autoAccept = true;
      await this.setNativeConfigOption("mode", "default").catch(() => undefined);
      return;
    }
    this.autoAccept = false;
    await this.setNativeConfigOption("mode", modeId);
  }

  private async setNativeConfigOption(configId: string, value: string | boolean): Promise<void> {
    if (!this.rpc || !this.nativeSessionId) return;
    const target = this.configOptions.find((o) => o.id === configId || o.category === configId);
    if (!target) return;
    if (target.currentValue === value) return;

    const resp = await this.rpc.request<Record<string, unknown>>("session/set_config_option", {
      sessionId: this.nativeSessionId,
      configId: target.id,
      ...(typeof value === "boolean" ? { type: "boolean", value } : { value: String(value) }),
    });
    if (resp && Array.isArray(resp.configOptions)) {
      this.configOptions = parseConfigOptions(resp.configOptions);
    }
  }

  private publishConfigState(): void {
    const config = deriveStateFromConfigOptions(this.configOptions, this.autoAccept, {
      sandbox: this.sandboxEnabled,
      eager_mcp: this.eagerMcpEnabled,
    });
    this.emit({
      type: "session.config",
      sessionId: this.boundarySessionId,
      config,
    });
  }

  private publishSessionMetrics(): void {
    const metrics: ProviderMetric[] = [];
    if (this.tierLabel) {
      metrics.push({ label: "Tier", value: this.tierLabel, tone: "ok" });
    }
    if (
      typeof this.lastUsage.contextWindowUsedTokens === "number" &&
      typeof this.lastUsage.contextWindowMaxTokens === "number" &&
      this.lastUsage.contextWindowMaxTokens > 0
    ) {
      const used = this.lastUsage.contextWindowUsedTokens;
      const max = this.lastUsage.contextWindowMaxTokens;
      const pct = Math.round((used / max) * 100);
      metrics.push({
        label: "Context",
        value: `${formatTokenCount(used)} / ${formatTokenCount(max)} (${pct}%)`,
        tone: pct >= 85 ? "danger" : pct >= 65 ? "warning" : "default",
      });
    }
    if (this.sandboxEnabled) {
      metrics.push({ label: "Sandbox", value: "On", tone: "ok" });
    }
    if (metrics.length > 0 || this.lastMetricsPublished) {
      this.lastMetricsPublished = metrics.length > 0;
      this.emit({
        type: "session.metrics",
        sessionId: this.boundarySessionId,
        metrics,
      });
    }
  }

  private buildTurnFooterMetrics(): ProviderMetric[] {
    const out: ProviderMetric[] = [];
    if (this.lastTurnTokens.input !== undefined || this.lastTurnTokens.output !== undefined) {
      const parts: string[] = [];
      if (this.lastTurnTokens.input !== undefined) {
        parts.push(`in ${formatTokenCount(this.lastTurnTokens.input)}`);
      }
      if (this.lastTurnTokens.output !== undefined) {
        parts.push(`out ${formatTokenCount(this.lastTurnTokens.output)}`);
      }
      out.push({ label: "Tokens", value: parts.join(" · ") });
    }
    if (
      typeof this.lastUsage.contextWindowUsedTokens === "number" &&
      typeof this.lastUsage.contextWindowMaxTokens === "number" &&
      this.lastUsage.contextWindowMaxTokens > 0
    ) {
      const pct = Math.round(
        (this.lastUsage.contextWindowUsedTokens / this.lastUsage.contextWindowMaxTokens) * 100,
      );
      out.push({
        label: "Ctx",
        value: `${formatTokenCount(this.lastUsage.contextWindowUsedTokens)} (${pct}%)`,
        tone: pct >= 85 ? "danger" : pct >= 65 ? "warning" : "default",
      });
    }
    return out;
  }

  private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
    if (method === "elicitation/create") {
      return this.handleElicitationRequest(params);
    }
    if (method !== "session/request_permission") {
      throw new Error(`Unsupported ACP client callback: ${method}`);
    }
    const req = (params ?? {}) as Record<string, unknown>;
    if (this.closed || this.activeTurn?.cancelling) {
      return { outcome: { outcome: "cancelled" } };
    }

    const rawOptions = Array.isArray(req.options) ? req.options : [];
    const options: AcpPermissionOption[] = rawOptions.flatMap((o) => {
      if (typeof o !== "object" || o === null) return [];
      const rec = o as Record<string, unknown>;
      if (typeof rec.optionId === "string" && typeof rec.name === "string" && typeof rec.kind === "string") {
        return [{ optionId: rec.optionId, name: rec.name, kind: rec.kind }];
      }
      return [];
    });

    const toolCall = (typeof req.toolCall === "object" && req.toolCall !== null
      ? req.toolCall
      : {}) as Record<string, unknown>;
    const callId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : `perm-${Date.now()}`;
    const snapshot = this.mergeAndRememberToolSnapshot(callId, toolCall);

    // Pre-snapshot file BEFORE approving (including in `full-access` mode) so rewind has exact pre-edit bytes!
    const mapped = mapAntigravityToolCall(snapshot, this.mcpServerNames);
    if (mapped.mutatedFilePath) {
      await this.fileSnapshots.captureBeforeWrite(
        this.userTurnIndex,
        mapped.mutatedFilePath,
        this.sessionConfig.cwd,
      );
    }

    const isPlanFeedback = mapped.artifactFeedbackRequest !== undefined;
    const isQuestion = mapped.askedQuestions !== undefined;

    if (this.autoAccept && !isPlanFeedback && !isQuestion) {
      const allowOnce =
        options.find((o) => o.kind === "allow_once") ??
        options.find((o) => o.kind.startsWith("allow"));
      if (allowOnce) {
        return { outcome: { outcome: "selected", optionId: allowOnce.optionId } };
      }
    }

    // Surface `_meta.antigravity.autoReview` escalation reason when available
    let description: string | undefined;
    const meta = (req._meta ?? toolCall._meta) as Record<string, unknown> | undefined;
    const autoReview = (meta?.antigravity as Record<string, unknown> | undefined)?.autoReview;
    if (typeof autoReview === "object" && autoReview !== null) {
      const reason =
        (autoReview as Record<string, unknown>).reason ??
        (autoReview as Record<string, unknown>).trigger ??
        (autoReview as Record<string, unknown>).summary;
      if (typeof reason === "string" && reason.trim()) {
        description = `Auto-review escalated: ${reason.trim()}`;
      }
    }

    const permissionId = `permission:${callId}:${++this.permissionSeq}`;

    return new Promise((resolve) => {
      this.pendingPermissions.set(permissionId, {
        kind: "tool_permission",
        turnId: this.activeTurn?.turnId,
        callId,
        options,
        resolve,
      });

      this.emit({
        type: "session.permission",
        sessionId: this.boundarySessionId,
        request: {
          id: permissionId,
          name: mapped.displayName,
          kind: isPlanFeedback ? "plan" : "tool",
          title: snapshot.title || mapped.displayName,
          description: mapped.artifactFeedbackRequest?.summary ?? description,
          input:
            typeof snapshot.input === "object" && snapshot.input !== null && !Array.isArray(snapshot.input)
              ? (snapshot.input as Record<string, JsonValue>)
              : undefined,
          detail: mapped.detail,
          actions: options.map((opt) => ({
            id: opt.optionId,
            label: opt.name,
            behavior: opt.kind.startsWith("allow") ? ("allow" as const) : ("deny" as const),
            variant: opt.kind === "allow_once" ? ("primary" as const) : undefined,
          })),
        },
      });
    });
  }

  private async handleElicitationRequest(params: unknown): Promise<unknown> {
    if (this.closed || this.activeTurn?.cancelling) {
      return { action: "cancel" };
    }

    const form = parseElicitationFormRequest(params);
    if (!form) {
      return { action: "decline" };
    }

    const permissionId = `elicit:${form.callId ?? "form"}:${++this.permissionSeq}`;
    return new Promise((resolve) => {
      this.pendingPermissions.set(permissionId, {
        kind: "elicitation",
        turnId: this.activeTurn?.turnId,
        callId: form.callId,
        form,
        resolve,
      });

      this.emit({
        type: "session.permission",
        sessionId: this.boundarySessionId,
        request: {
          id: permissionId,
          name: "ask_question",
          kind: "question",
          title: form.fields.length === 1 ? "Question" : "Questions",
          description: form.message || undefined,
          input: { questions: form.paseoQuestions },
        },
      });
    });
  }

  private async handleNotification(method: string, params: unknown): Promise<void> {
    if (method !== "session/update" || typeof params !== "object" || params === null) return;
    const rec = params as Record<string, unknown>;
    if (rec.sessionId !== this.nativeSessionId) return;
    const update = rec.update as Record<string, unknown> | undefined;
    if (!update || typeof update.sessionUpdate !== "string") return;

    const kind = update.sessionUpdate;
    if (this.replayMode) {
      this.lastReplayEventAt = performance.now();
      if (this.replayMode === "skip") {
        // Still track turn index and step-keyed `messageId` silently so subsequent Rewind tokens stay accurate.
        if (kind === "user_message_chunk") {
          const rawMsgId = typeof update.messageId === "string" && update.messageId ? update.messageId : undefined;
          const id = this.resolveChunkTimelineId(kind, rawMsgId);
          if (this.activeReplayedUserChunkKey !== id) {
            this.activeReplayedUserChunkKey = id;
            this.userTurnIndex += 1;
          }
          return;
        }
        if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
          this.activeReplayedUserChunkKey = null;
          if (typeof update.messageId === "string" && update.messageId) {
            this.lastStepMessageId = update.messageId;
          }
          return;
        }
        if (
          kind === "available_commands_update" ||
          kind === "current_mode_update" ||
          kind === "config_option_update" ||
          kind === "usage_update"
        ) {
          this.handleStateNotification(kind, update);
        }
        return;
      }
    }

    if (
      kind === "user_message_chunk" ||
      kind === "agent_message_chunk" ||
      kind === "agent_thought_chunk"
    ) {
      this.handleMessageChunk(kind, update);
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      await this.handleToolNotification(kind, update);
      return;
    }

    this.handleStateNotification(kind, update);
  }

  private handleMessageChunk(
    kind: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk",
    update: Record<string, unknown>,
  ): void {
    if (kind === "user_message_chunk" && this.replayMode !== "replay") {
      this.fallbackChunkIds.clear();
      return;
    }

    const content = update.content as Record<string, unknown> | undefined;
    if (!content || content.type !== "text" || typeof content.text !== "string") return;

    const rawMsgId = typeof update.messageId === "string" && update.messageId ? update.messageId : undefined;

    if (kind === "user_message_chunk") {
      this.fallbackChunkIds.delete("agent_message_chunk");
      this.fallbackChunkIds.delete("agent_thought_chunk");
      const id = this.resolveChunkTimelineId(kind, rawMsgId);
      const isNewUserTurn = this.activeReplayedUserChunkKey !== id;
      let revertToken: JsonValue | undefined;
      if (isNewUserTurn) {
        this.activeReplayedUserChunkKey = id;
        const turnIndex = ++this.userTurnIndex;
        revertToken = {
          turnIndex,
          forkAfterMessageId: this.lastStepMessageId,
        };
      }

      const nextText = `${this.chunkTexts.get(id) ?? ""}${content.text}`;
      this.chunkTexts.set(id, nextText);
      this.emit({
        type: "timeline.item",
        sessionId: this.boundarySessionId,
        item: {
          type: "user_message",
          id,
          text: nextText,
          ...(rawMsgId ? { messageId: rawMsgId } : {}),
          ...(revertToken ? { revertToken } : {}),
        },
      });
      return;
    }

    this.activeReplayedUserChunkKey = null;
    this.fallbackChunkIds.delete(
      kind === "agent_message_chunk" ? "agent_thought_chunk" : "agent_message_chunk",
    );
    this.fallbackChunkIds.delete("user_message_chunk");

    // Track latest step-keyed `messageId` from `agy 1.5.28+` for per-turn `session/fork`!
    if (rawMsgId) {
      this.lastStepMessageId = rawMsgId;
    }

    const id = this.resolveChunkTimelineId(kind, rawMsgId);
    const nextText = `${this.chunkTexts.get(id) ?? ""}${content.text}`;
    this.chunkTexts.set(id, nextText);

    this.emit({
      type: "timeline.item",
      sessionId: this.boundarySessionId,
      item:
        kind === "agent_message_chunk"
          ? {
              type: "assistant_message",
              id,
              text: nextText,
              ...(rawMsgId ? { messageId: rawMsgId } : {}),
            }
          : {
              type: "reasoning",
              id,
              text: nextText,
            },
    });
  }

  private resolveChunkTimelineId(kind: string, nativeMsgId?: string): string {
    if (nativeMsgId) {
      this.fallbackChunkIds.delete(kind);
      return JSON.stringify([kind, nativeMsgId]);
    }
    let id = this.fallbackChunkIds.get(kind);
    if (!id) {
      id = `${kind}:${++this.chunkSeq}`;
      this.fallbackChunkIds.set(kind, id);
    }
    return id;
  }

  private mergeAndRememberToolSnapshot(
    callId: string,
    raw: Record<string, unknown>,
  ): RawAcpToolSnapshot {
    const prev = this.toolSnapshots.get(callId);
    const rawLocations = Array.isArray(raw.locations)
      ? raw.locations.flatMap((l) => {
          if (typeof l === "string") return [l];
          if (typeof l === "object" && l !== null && typeof (l as Record<string, unknown>).path === "string") {
            return [(l as Record<string, unknown>).path as string];
          }
          return [];
        })
      : undefined;

    const statusRaw = typeof raw.status === "string" ? raw.status : prev?.status ?? "in_progress";
    const status: RawAcpToolSnapshot["status"] =
      statusRaw === "pending" ||
      statusRaw === "in_progress" ||
      statusRaw === "completed" ||
      statusRaw === "failed"
        ? statusRaw
        : "in_progress";

    const meta = raw._meta as Record<string, unknown> | undefined;
    const autoReview = ((meta?.antigravity as Record<string, unknown> | undefined)?.autoReview ??
      prev?.autoReview) as JsonValue | undefined;

    const next: RawAcpToolSnapshot = {
      id: callId,
      name: typeof raw.name === "string" ? raw.name : prev?.name,
      title: typeof raw.title === "string" ? raw.title : prev?.title ?? (typeof raw.name === "string" ? raw.name : "tool"),
      kind: typeof raw.kind === "string" ? raw.kind : prev?.kind,
      status,
      input: (
        raw.rawInput !== undefined
          ? raw.rawInput
          : raw.args !== undefined
            ? raw.args
            : prev?.input ?? null
      ) as JsonValue,
      output: (raw.rawOutput !== undefined ? raw.rawOutput : prev?.output ?? null) as JsonValue,
      content: (raw.content !== undefined ? raw.content : prev?.content) as JsonValue | undefined,
      locations: rawLocations ?? prev?.locations ?? [],
      autoReview,
    };

    this.toolSnapshots.set(callId, next);
    return next;
  }

  private async handleToolNotification(
    kind: "tool_call" | "tool_call_update",
    update: Record<string, unknown>,
  ): Promise<void> {
    if (kind === "tool_call") {
      this.fallbackChunkIds.clear();
      this.activeReplayedUserChunkKey = null;
    }
    const callId = typeof update.toolCallId === "string" ? update.toolCallId : null;
    if (!callId) return;

    const snapshot = this.mergeAndRememberToolSnapshot(callId, update);
    const mapped = mapAntigravityToolCall(snapshot, this.mcpServerNames);

    // Clear any lingering permission card once the agent marks this tool call completed or failed.
    if (snapshot.status === "completed" || snapshot.status === "failed") {
      this.cancelPendingPermissionsForCall(callId);
    }

    // Capture pre-edit file snapshot before an active turn mutates the file
    if (
      this.replayMode === null &&
      mapped.mutatedFilePath &&
      (snapshot.status === "pending" || snapshot.status === "in_progress")
    ) {
      await this.fileSnapshots.captureBeforeWrite(
        this.userTurnIndex,
        mapped.mutatedFilePath,
        this.sessionConfig.cwd,
      );
    }

    if (mapped.todoItem) {
      this.emit({
        type: "timeline.item",
        sessionId: this.boundarySessionId,
        item: mapped.todoItem,
      });
    }

    const timelineStatus =
      snapshot.status === "completed"
        ? "completed"
        : snapshot.status === "failed"
          ? "failed"
          : "running";

    const item: ProviderTimelineItem =
      timelineStatus === "failed"
        ? {
            type: "tool_call",
            id: snapshot.id,
            callId: snapshot.id,
            name: mapped.displayName,
            detail: mapped.detail,
            status: "failed",
            error: snapshot.output ?? "Tool call failed",
            ...(snapshot.autoReview ? { metadata: { autoReview: snapshot.autoReview } } : {}),
          }
        : {
            type: "tool_call",
            id: snapshot.id,
            callId: snapshot.id,
            name: mapped.displayName,
            detail: mapped.detail,
            status: timelineStatus,
            error: null,
            ...(snapshot.autoReview ? { metadata: { autoReview: snapshot.autoReview } } : {}),
          };

    this.emit({
      type: "timeline.item",
      sessionId: this.boundarySessionId,
      item,
    });

    // Notify user cleanly when an Artifact explicitly asks for plan/review feedback
    if (
      this.replayMode === null &&
      snapshot.status === "completed" &&
      mapped.artifactFeedbackRequest
    ) {
      this.emit({
        type: "session.notice",
        sessionId: this.boundarySessionId,
        notice: {
          id: `artifact-feedback-${snapshot.id}`,
          severity: "info",
          title: "Artifact ready for review",
          description: `${mapped.artifactFeedbackRequest.summary} — open the Antigravity Artifacts panel to review and approve.`,
        },
      });
    }
  }

  private handleStateNotification(kind: string, update: Record<string, unknown>): void {
    if (kind === "plan" && Array.isArray(update.entries)) {
      this.emit({
        type: "timeline.item",
        sessionId: this.boundarySessionId,
        item: {
          type: "todo",
          id: "acp-plan",
          items: update.entries.flatMap((entry, idx) => {
            if (typeof entry !== "object" || entry === null) return [];
            const e = entry as Record<string, unknown>;
            const content = typeof e.content === "string" ? e.content : "";
            const st = e.status === "completed" || e.status === "in_progress" ? e.status : "pending";
            return [
              {
                id: String(idx),
                text: content,
                completed: st === "completed",
                status: st,
              },
            ];
          }),
        },
      });
      return;
    }

    if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
      const commands: ProviderCommand[] = update.availableCommands.flatMap((raw) => {
        if (typeof raw !== "object" || raw === null) return [];
        const c = raw as Record<string, unknown>;
        if (typeof c.name !== "string") return [];
        const inputObj = typeof c.input === "object" && c.input !== null ? (c.input as Record<string, unknown>) : undefined;
        return [
          {
            name: c.name,
            description: typeof c.description === "string" ? c.description : "",
            argumentHint: typeof inputObj?.hint === "string" ? inputObj.hint : undefined,
            kind: BUILTIN_SLASH_COMMANDS.has(c.name) ? ("command" as const) : ("skill" as const),
          },
        ];
      });
      this.emit({
        type: "session.commands",
        sessionId: this.boundarySessionId,
        commands,
      });
      this.receivedInitialCommands = true;
      this.initialCommandsWaiter?.();
      return;
    }

    if (kind === "current_mode_update" && typeof update.currentModeId === "string") {
      this.configOptions = this.configOptions.map((o) =>
        o.category === "mode" || o.id === "mode" ? { ...o, currentValue: update.currentModeId as string } : o,
      );
      this.publishConfigState();
      return;
    }

    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      this.configOptions = parseConfigOptions(update.configOptions);
      this.publishConfigState();
      return;
    }

    if (kind === "usage_update") {
      const used = typeof update.used === "number" ? update.used : this.lastUsage.contextWindowUsedTokens;
      const size = typeof update.size === "number" ? update.size : this.lastUsage.contextWindowMaxTokens;
      const meta = update._meta as Record<string, unknown> | undefined;
      const agy = meta?.antigravity as Record<string, unknown> | undefined;
      const turnUsage = agy?.turnUsage as Record<string, unknown> | undefined;

      const inTok = typeof turnUsage?.inputTokens === "number" ? turnUsage.inputTokens : undefined;
      const outTok = typeof turnUsage?.outputTokens === "number" ? turnUsage.outputTokens : undefined;
      if (inTok !== undefined) this.lastTurnTokens.input = inTok;
      if (outTok !== undefined) this.lastTurnTokens.output = outTok;

      this.lastUsage = {
        ...this.lastUsage,
        ...(used !== undefined ? { contextWindowUsedTokens: used } : {}),
        ...(size !== undefined ? { contextWindowMaxTokens: size } : {}),
        ...(inTok !== undefined ? { inputTokens: inTok } : {}),
        ...(outTok !== undefined ? { outputTokens: outTok } : {}),
      };
      this.emit({
        type: "session.usage",
        sessionId: this.boundarySessionId,
        turnId: this.activeTurn?.turnId,
        usage: this.lastUsage,
      });
      this.publishSessionMetrics();
      return;
    }

    if (kind === "compaction_update" && typeof update.compactionId === "string") {
      this.emit({
        type: "timeline.item",
        sessionId: this.boundarySessionId,
        item: {
          type: "compaction",
          id: update.compactionId,
          status: update.status === "completed" ? "completed" : "loading",
        },
      });
    }
  }

  private closeDanglingToolItems(finalState: "completed" | "canceled" | "failed"): void {
    for (const [id, snap] of this.toolSnapshots) {
      if (snap.status !== "pending" && snap.status !== "in_progress") continue;
      const mappedCheck = mapAntigravityToolCall(snap, this.mcpServerNames);
      if (finalState === "completed" && !mappedCheck.keepsTurnOpen) {
        continue;
      }
      const nextStatus = finalState === "completed" ? "completed" : "failed";
      const updated: RawAcpToolSnapshot = { ...snap, status: nextStatus };
      this.toolSnapshots.set(id, updated);
      const mapped = mapAntigravityToolCall(updated, this.mcpServerNames);
      this.emit({
        type: "timeline.item",
        sessionId: this.boundarySessionId,
        item:
          finalState === "completed"
            ? {
                type: "tool_call",
                id,
                callId: id,
                name: mapped.displayName,
                detail: mapped.detail,
                status: "completed",
                error: null,
              }
            : finalState === "canceled"
              ? {
                  type: "tool_call",
                  id,
                  callId: id,
                  name: mapped.displayName,
                  detail: mapped.detail,
                  status: "canceled",
                  error: null,
                }
              : {
                  type: "tool_call",
                  id,
                  callId: id,
                  name: mapped.displayName,
                  detail: mapped.detail,
                  status: "failed",
                  error: "Interrupted",
                },
      });
    }
  }

  private cancelPendingPermissions(): void {
    for (const [permissionId, pending] of this.pendingPermissions) {
      pending.resolve(
        pending.kind === "elicitation"
          ? { action: "cancel" }
          : { outcome: { outcome: "cancelled" } },
      );
      this.emit({
        type: "session.permission_resolved",
        sessionId: this.boundarySessionId,
        permissionId,
      });
    }
    this.pendingPermissions.clear();
  }

  private cancelPendingPermissionsForCall(callId: string): void {
    for (const [permissionId, pending] of this.pendingPermissions) {
      if (pending.callId !== callId) continue;
      this.pendingPermissions.delete(permissionId);
      pending.resolve(
        pending.kind === "elicitation"
          ? { action: "cancel" }
          : { outcome: { outcome: "cancelled" } },
      );
      this.emit({
        type: "session.permission_resolved",
        sessionId: this.boundarySessionId,
        permissionId,
      });
    }
  }

  private async waitForInitialCommands(timeoutMs: number): Promise<void> {
    if (this.receivedInitialCommands) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
      this.initialCommandsWaiter = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.initialCommandsWaiter = null;
  }

  private async waitForReplayQuietPeriod(quietMs: number): Promise<void> {
    while (!this.closed) {
      const elapsed = performance.now() - this.lastReplayEventAt;
      if (elapsed >= quietMs) return;
      await new Promise((resolve) => setTimeout(resolve, Math.max(25, quietMs - elapsed)));
    }
  }
}

async function discoverCatalogOnce(options: {
  cwd?: string;
  clientInfo: { name: string; title?: string; version: string };
  launch?: Parameters<typeof resolveAgyRuntime>[0]["launch"];
  settings: AntigravityProSettings;
  signal: AbortSignal;
}): Promise<ProviderCatalog> {
  const resolved = await resolveAgyRuntime({
    launch: options.launch,
    preferredPath: options.settings.agyPath,
  });
  if (options.signal.aborted) {
    throw new Error("Catalog discovery aborted");
  }
  const rpc = AgyAcpRpcProcess.spawn({
    command: resolved.binary,
    args: [...resolved.prefixArgs, "acp"],
    cwd: options.cwd,
    env: resolved.env,
    handlers: {
      onNotification: () => undefined,
      onRequest: async () => ({ outcome: { outcome: "cancelled" } }),
      onClose: () => undefined,
    },
  });

  const onAbort = () => {
    void rpc.close();
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  try {
    await rpc.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: options.clientInfo,
      },
      15_000,
    );

    const sessionResp = await rpc.request<Record<string, unknown>>(
      "session/new",
      {
        cwd: options.cwd ?? process.cwd(),
        mcpServers: [],
      },
      20_000,
    );
    const sid = String(sessionResp.sessionId);
    let configOptions = parseConfigOptions(sessionResp.configOptions);
    const baseState = deriveStateFromConfigOptions(configOptions, false, {});
    const defaultModel = baseState.model;

    // Query per-model thinking levels (Orchestrator models have none, Gemini/Claude vary)
    const enrichedModels: ProviderModel[] = [];
    for (const model of baseState.models) {
      if (options.signal.aborted) break;
      const modelOpt = configOptions.find((o) => o.category === "model" || o.id === "model");
      if (modelOpt && modelOpt.currentValue !== model.id) {
        const updated = await rpc.request<Record<string, unknown>>(
          "session/set_config_option",
          {
            sessionId: sid,
            configId: modelOpt.id,
            value: model.id,
          },
          8_000,
        );
        if (updated && Array.isArray(updated.configOptions)) {
          configOptions = parseConfigOptions(updated.configOptions);
        }
      }
      const snap = deriveStateFromConfigOptions(configOptions, false, {});
      enrichedModels.push({
        ...model,
        isDefault: model.id === defaultModel,
        thinkingOptions: [...snap.thinkingOptions],
        defaultThinkingOptionId: snap.thinkingOption,
      });
    }

    await rpc.request("session/close", { sessionId: sid }, 1500).catch(() => undefined);

    return {
      models: enrichedModels,
      modes: baseState.modes,
      defaultModel,
      defaultMode: "auto",
    };
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    await rpc.close();
  }
}

async function listSessionsOnce(options: {
  cwd?: string;
  limit?: number;
  clientInfo: { name: string; title?: string; version: string };
  launch?: Parameters<typeof resolveAgyRuntime>[0]["launch"];
  settings: AntigravityProSettings;
  signal: AbortSignal;
}): Promise<ProviderSessionSummary[]> {
  const resolved = await resolveAgyRuntime({
    launch: options.launch,
    preferredPath: options.settings.agyPath,
  });
  if (options.signal.aborted) {
    return [];
  }
  const rpc = AgyAcpRpcProcess.spawn({
    command: resolved.binary,
    args: [...resolved.prefixArgs, "acp"],
    cwd: options.cwd,
    env: resolved.env,
    handlers: {
      onNotification: () => undefined,
      onRequest: async () => ({ outcome: { outcome: "cancelled" } }),
      onClose: () => undefined,
    },
  });

  const onAbort = () => {
    void rpc.close();
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  try {
    await rpc.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: options.clientInfo,
      },
      15_000,
    );

    const maxWanted = Math.min(options.limit ?? 50, 100);
    const out: ProviderSessionSummary[] = [];
    let cursor: string | undefined;

    do {
      const page = await rpc.request<Record<string, unknown>>(
        "session/list",
        {
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(cursor ? { cursor } : {}),
        },
        10_000,
      );
      const rawSessions = Array.isArray(page.sessions) ? page.sessions : [];
      for (const s of rawSessions) {
        if (typeof s !== "object" || s === null) continue;
        const rec = s as Record<string, unknown>;
        if (typeof rec.sessionId !== "string") continue;
        out.push({
          persistence: encodePersistence(rec.sessionId),
          cwd: typeof rec.cwd === "string" ? rec.cwd : (options.cwd ?? process.cwd()),
          title: typeof rec.title === "string" ? rec.title : undefined,
          updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : undefined,
        });
      }
      cursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
    } while (cursor && out.length < maxWanted && !options.signal.aborted);

    return out.slice(0, maxWanted);
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    await rpc.close();
  }
}

export function createAntigravityProProvider(options: {
  getSettings: () => AntigravityProSettings;
  waitForSettings?: () => Promise<void>;
  onTurnCompleted?: () => void;
}): ProviderRegistration {
  const waitForSettings = options.waitForSettings ?? (() => Promise.resolve());
  return {
    id: PROVIDER_ID,
    label: "Antigravity Pro",
    description: "Native deep Antigravity integration (3-scope Rewind, Steer, Plan/Artifacts, Subagents)",
    icon: "icon.svg",
    command: resolveDefaultAgyCommandSync(),
    launchWrap: true,
    // Anti-risk-control: NEVER poll catalog on a background timer; refresh only on demand or binary update!
    catalogRefresh: "on_demand",
    docsUrl: "https://antigravity.google/docs/getting-started",

    async getCatalogCacheKey(catalogOptions) {
      await waitForSettings();
      const resolved = await resolveAgyRuntime({
        launch: catalogOptions.launch,
        preferredPath: options.getSettings().agyPath,
      }).catch(() => null);
      if (!resolved) return "antigravity-pro:uninstalled";
      const fp = (await getBinaryFingerprint(resolved.binary)) ?? resolved.binary;
      return createHash("sha256")
        .update(JSON.stringify(["antigravity-pro:v1", fp, resolved.prefixArgs]))
        .digest("hex");
    },

    installation: {
      installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
      updateUrl: "https://antigravity.google/docs/changelog",
      async inspect({ launch, signal }) {
        await waitForSettings();
        try {
          const resolved = await resolveAgyRuntime({
            launch,
            preferredPath: options.getSettings().agyPath,
          });
          const version = await readAgyVersion(resolved, signal);
          return version ? { status: "installed", version } : { status: "installed" };
        } catch {
          return { status: "not_installed" };
        }
      },
      async update({ launch, signal, report }) {
        await waitForSettings();
        const resolved = await resolveAgyRuntime({
          launch,
          preferredPath: options.getSettings().agyPath,
        });
        report({ type: "message", text: `Running ${resolved.binary} update...` });
        const child = spawnProcess(resolved.binary, [...resolved.prefixArgs, "update"], {
          env: resolved.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const onAbort = () => {
          child.kill("SIGTERM");
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          child.stdout?.setEncoding("utf8");
          child.stderr?.setEncoding("utf8");
          child.stdout?.on("data", (chunk: string) => report({ type: "stdout", text: chunk }));
          child.stderr?.on("data", (chunk: string) => report({ type: "stderr", text: chunk }));
          const exitCode = await new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code) => resolve(code));
          });
          if (exitCode !== 0) {
            return { status: "failed", message: `agy update exited with code ${exitCode ?? "unknown"}` };
          }
          const newVer = await readAgyVersion(resolved, signal).catch(() => undefined);
          return {
            status: "succeeded",
            message: newVer ? `Updated Antigravity CLI to ${newVer}` : "Antigravity CLI update complete",
          };
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      },
    },

    async status({ launch }) {
      await waitForSettings();
      try {
        const resolved = await resolveAgyRuntime({
          launch,
          preferredPath: options.getSettings().agyPath,
        });
        const signIn = describeSignIn(resolved.env);
        const version = await readAgyVersion(resolved);
        if (!version) {
          return {
            available: false,
            diagnostic: `Antigravity CLI did not report its version. Install ${MIN_AGY_VERSION_LABEL}+.\n${signIn}`,
          };
        }
        const triplet = parseSemverTriplet(version);
        if (triplet && !isVersionAtLeast(triplet, MIN_AGY_VERSION)) {
          return {
            available: false,
            diagnostic: `Antigravity CLI ${version} is older than ${MIN_AGY_VERSION_LABEL}. Run 'agy update'.\n${signIn}`,
          };
        }
        return {
          available: true,
          diagnostic: `Binary: ${resolved.binary}\nVersion: ${version}\n${signIn}`,
        };
      } catch (error) {
        return {
          available: false,
          diagnostic: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async connect(request): Promise<ProviderConnection> {
      await waitForSettings();
      if (!request.versions.includes(PROVIDER_PROTOCOL_VERSION)) {
        throw new Error(`Antigravity Pro requires Paseo provider protocol v${PROVIDER_PROTOCOL_VERSION}`);
      }

      const capabilities = negotiateProviderCapabilities(request.capabilities, OFFERED_CAPABILITIES);
      const clientInfo = request.clientInfo ?? {
        name: "paseo",
        title: "Paseo",
        version: "0.18.1",
      };

      const listeners = new Set<(event: ProviderEvent) => void>();
      const sessions = new Map<
        string,
        { runtime: AntigravitySessionRuntime; lane: Promise<void> }
      >();
      const cancellable = new Map<string, AbortController>();
      let closed = false;

      const emit = (event: ProviderEvent) => {
        if (closed) return;
        const validated = ProviderEventSchema.parse(event);
        for (const listener of listeners) {
          listener(validated);
        }
      };

      const enqueueSessionOp = (sessionId: string, fn: (rt: AntigravitySessionRuntime) => Promise<void>) => {
        const entry = sessions.get(sessionId);
        if (!entry) {
          throw new Error(`Unknown Antigravity session: ${sessionId}`);
        }
        const next = entry.lane.then(() => fn(entry.runtime));
        entry.lane = next.catch(() => undefined);
        return next;
      };

      return {
        version: PROVIDER_PROTOCOL_VERSION,
        capabilities,

        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },

        async send(rawInput) {
          if (closed) throw new Error("Antigravity Pro connection is closed");
          const input = ProviderInputSchema.parse(rawInput);

          if (input.type === "request.cancel") {
            cancellable.get(input.requestId)?.abort();
            return;
          }

          requireProviderCapabilities(capabilities, input);

          const controller = new AbortController();
          if (input.type === "catalog" || input.type === "sessions") {
            cancellable.set(input.requestId, controller);
          }

          void (async () => {
            try {
              switch (input.type) {
                case "catalog": {
                  const catalog = await discoverCatalogOnce({
                    cwd: input.cwd,
                    clientInfo,
                    launch: request.launch,
                    settings: options.getSettings(),
                    signal: controller.signal,
                  });
                  if (!controller.signal.aborted) {
                    emit({ type: "catalog", requestId: input.requestId, catalog });
                  }
                  return;
                }
                case "sessions": {
                  const list = await listSessionsOnce({
                    cwd: input.cwd,
                    limit: input.limit,
                    clientInfo,
                    launch: request.launch,
                    settings: options.getSettings(),
                    signal: controller.signal,
                  });
                  if (!controller.signal.aborted) {
                    emit({ type: "sessions", requestId: input.requestId, sessions: list });
                  }
                  return;
                }
                case "session.open": {
                  if (sessions.has(input.sessionId)) {
                    throw new Error(`Session already exists: ${input.sessionId}`);
                  }
                  const runtime = new AntigravitySessionRuntime(
                    input.sessionId,
                    clientInfo,
                    options.getSettings,
                    request.launch,
                    emit,
                    options.onTurnCompleted,
                  );
                  sessions.set(input.sessionId, { runtime, lane: Promise.resolve() });
                  try {
                    await runtime.open(input, capabilities);
                  } catch (err) {
                    sessions.delete(input.sessionId);
                    await runtime.close();
                    throw err;
                  }
                  return;
                }
                case "session.prompt": {
                  await enqueueSessionOp(input.sessionId, (rt) => rt.prompt(input));
                  return;
                }
                case "session.interrupt": {
                  const entry = sessions.get(input.sessionId);
                  if (!entry) throw new Error(`Unknown session: ${input.sessionId}`);
                  await entry.runtime.interrupt();
                  emit({ type: "request.completed", requestId: input.requestId });
                  return;
                }
                case "session.permission": {
                  const entry = sessions.get(input.sessionId);
                  if (!entry) throw new Error(`Unknown session: ${input.sessionId}`);
                  entry.runtime.respondToPermission(input.permissionId, input.response);
                  return;
                }
                case "session.configure": {
                  await enqueueSessionOp(input.sessionId, (rt) => rt.configure(input.changes));
                  emit({ type: "request.completed", requestId: input.requestId });
                  return;
                }
                case "session.revert": {
                  await enqueueSessionOp(input.sessionId, (rt) => rt.revert(input));
                  emit({ type: "request.completed", requestId: input.requestId });
                  return;
                }
                case "session.close": {
                  const entry = sessions.get(input.sessionId);
                  sessions.delete(input.sessionId);
                  if (entry) {
                    await entry.runtime.close();
                  }
                  emit({ type: "session.closed", sessionId: input.sessionId });
                  emit({ type: "request.completed", requestId: input.requestId });
                  return;
                }
                case "session.can_stop_runtime": {
                  emit({
                    type: "session.can_stop_runtime",
                    requestId: input.requestId,
                    sessionId: input.sessionId,
                    canStop: true,
                  });
                  return;
                }
                case "session.archive":
                case "session.unarchive": {
                  emit({
                    type: "request.failed",
                    requestId: input.requestId,
                    error: { message: `Antigravity ACP does not support ${input.type}` },
                  });
                  return;
                }
              }
            } catch (error) {
              if (controller.signal.aborted) return;
              const message = error instanceof Error ? error.message : String(error);
              if (input.type === "session.prompt") {
                emit({
                  type: "session.prompt_result",
                  sessionId: input.sessionId,
                  clientMessageId: input.prompt.clientMessageId,
                  result: { type: "failed", error: { message } },
                });
              } else if ("requestId" in input && input.requestId) {
                emit({
                  type: "request.failed",
                  requestId: input.requestId,
                  error: { message },
                });
              } else if ("sessionId" in input) {
                emit({
                  type: "session.runtime_failed",
                  sessionId: input.sessionId,
                  error: { message },
                });
              }
            } finally {
              if ("requestId" in input && input.requestId) {
                cancellable.delete(input.requestId);
              }
            }
          })();
        },

        async close() {
          if (closed) return;
          closed = true;
          for (const c of cancellable.values()) {
            c.abort();
          }
          cancellable.clear();
          const active = [...sessions.values()];
          sessions.clear();
          await Promise.all(active.map(({ runtime }) => runtime.close()));
          listeners.clear();
        },
      };
    },
  };
}
