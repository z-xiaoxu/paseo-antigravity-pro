import type { JsonValue } from "./json-types.js";
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const ShellInputSchema = z.object({
  CommandLine: z.string(),
  IsDaemon: z.boolean().optional(),
  toolSummary: z.string().optional(),
});

const ShellOutputSchema = z.object({
  output: z.string().optional(),
  exit_code: z.number().nullable().optional(),
});

const ReadFileInputSchema = z.object({
  Path: z.string().optional(),
  StartLine: z.number().int().positive().optional(),
  EndLine: z.number().int().positive().optional(),
});

const ArtifactMetadataSchema = z.object({
  Summary: z.string(),
  UserFacing: z.boolean(),
  RequestFeedback: z.boolean(),
});

const WriteFileInputSchema = z.object({
  Path: z.string(),
  Content: z.string().optional(),
  ArtifactMetadata: ArtifactMetadataSchema.optional(),
});

const EditPairSchema = z.object({
  Target: z.string(),
  Replacement: z.string(),
});

const EditFileInputSchema = z.object({
  Path: z.string(),
  Target: z.string().optional(),
  Replacement: z.string().optional(),
  Edits: z.array(EditPairSchema).optional(),
  ArtifactMetadata: ArtifactMetadataSchema.optional(),
});

const WebSearchInputSchema = z.object({
  query: z.string(),
  domain: z.string().optional(),
});

const GrepInputSchema = z.object({
  Query: z.string().optional(),
  Pattern: z.string().optional(),
  SearchPath: z.string().optional(),
});

const SubagentInputSchema = z.object({
  TypeName: z.string().optional(),
  Role: z.string().optional(),
  Prompt: z.string().optional(),
  Model: z.string().optional(),
});

const UpdateStepsInputSchema = z.object({
  steps: z.array(
    z.object({
      title: z.string(),
      status: z.enum(["pending", "in_progress", "done", "completed", "skipped", "failed"]),
    }),
  ),
});

const AskQuestionInputSchema = z.object({
  questions: z.array(
    z.object({
      question: z.string(),
      options: z.array(z.string()),
      is_multi_select: z.boolean().optional(),
    }),
  ),
});

const ScheduleInputSchema = z.object({
  Prompt: z.string(),
  DurationSeconds: z.number().optional(),
  CronExpression: z.string().optional(),
  IsDaemon: z.boolean().optional(),
});

const CallMcpToolInputSchema = z.object({
  ServerName: z.string(),
  ToolName: z.string(),
  Arguments: z.unknown().optional(),
});

const AcpDiffContentBlockSchema = z.object({
  type: z.literal("diff"),
  path: z.string().optional(),
  oldText: z.string().nullish(),
  newText: z.string().nullish(),
});

export interface RawAcpToolSnapshot {
  id: string;
  name?: string;
  title: string;
  kind?: string;
  status: "pending" | "in_progress" | "completed" | "failed";
  input: JsonValue;
  output: JsonValue;
  content?: JsonValue;
  locations: readonly string[];
  autoReview?: JsonValue;
}

export interface MappedAntigravityToolResult {
  displayName: string;
  detail: ProviderToolCallDetail;
  todoItem?: Extract<ProviderTimelineItem, { type: "todo" }>;
  mutatedFilePath?: string;
  artifactFeedbackRequest?: {
    filePath: string;
    summary: string;
  };
  spawnedSubagent?: {
    conversationId?: string;
    role: string;
    typeName: string;
    prompt: string;
  };
  askedQuestions?: z.infer<typeof AskQuestionInputSchema>["questions"];
  keepsTurnOpen: boolean;
}

function stringifyOutput(output: JsonValue): string {
  if (typeof output === "string") return output;
  if (output === null || output === undefined) return "";
  if (typeof output === "object" && !Array.isArray(output)) {
    if (typeof output.output === "string") return output.output;
    if (typeof output.text === "string") return output.text;
  }
  return JSON.stringify(output, null, 2);
}

function buildUnifiedDiffPreview(edits: ReadonlyArray<{ Target: string; Replacement: string }>): string {
  return edits
    .map((pair) => {
      const targetLines = pair.Target.length > 0 ? pair.Target.split("\n") : [];
      const replacementLines = pair.Replacement.length > 0 ? pair.Replacement.split("\n") : [];
      const removed = targetLines.map((line) => `-${line}`).join("\n");
      const added = replacementLines.map((line) => `+${line}`).join("\n");
      const body = [removed, added].filter(Boolean).join("\n");
      return `@@ -1,${targetLines.length} +1,${replacementLines.length} @@\n${body}`;
    })
    .join("\n");
}

function extractAcpDiffBlock(content: JsonValue | undefined): {
  path?: string;
  oldString?: string;
  newString?: string;
  unifiedDiff?: string;
} | null {
  if (!Array.isArray(content)) return null;
  const diffs: Array<z.infer<typeof AcpDiffContentBlockSchema>> = [];
  for (const item of content) {
    const parsed = AcpDiffContentBlockSchema.safeParse(item);
    if (parsed.success) diffs.push(parsed.data);
  }
  if (diffs.length === 0) return null;
  if (diffs.length === 1) {
    return {
      path: diffs[0]!.path,
      oldString: diffs[0]!.oldText ?? undefined,
      newString: diffs[0]!.newText ?? undefined,
    };
  }
  return {
    path: diffs[0]!.path,
    unifiedDiff: buildUnifiedDiffPreview(
      diffs.map((d) => ({ Target: d.oldText ?? "", Replacement: d.newText ?? "" })),
    ),
  };
}

function extractSubagentConversationId(output: JsonValue): string | undefined {
  const text = stringifyOutput(output);
  const match =
    /conversation[_\s-]*id["':=\s]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
      text,
    ) ?? /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(text);
  return match?.[1];
}

export function mapAntigravityToolCall(
  call: RawAcpToolSnapshot,
  mcpServerNames: readonly string[],
): MappedAntigravityToolResult {
  const rawName = call.name ?? call.title ?? "tool";

  // 1. Lazy-loaded MCP bridge (`call_mcp_tool`)
  if (rawName === "call_mcp_tool") {
    const parsed = CallMcpToolInputSchema.safeParse(call.input);
    if (parsed.success) {
      const displayName = `${parsed.data.ServerName}.${parsed.data.ToolName}`;
      return {
        displayName,
        detail: {
          type: "unknown",
          input: (parsed.data.Arguments as JsonValue) ?? {},
          output: call.output,
        },
        keepsTurnOpen: true,
      };
    }
  }

  // 2. Direct wire MCP tool (`mcp_<server>_<tool>`)
  if (rawName.startsWith("mcp_")) {
    const qualified = rawName.slice("mcp_".length);
    const candidates = [...new Set([...mcpServerNames, "paseo"])].filter((server) =>
      qualified.startsWith(`${server}_`),
    );
    const server = candidates.length === 1 ? candidates[0] : undefined;
    let cleanedInput = call.input;
    if (typeof cleanedInput === "object" && cleanedInput !== null && !Array.isArray(cleanedInput)) {
      const { toolSummary: _ignored, ...rest } = cleanedInput;
      cleanedInput = rest;
    }
    return {
      displayName: server ? `${server}.${qualified.slice(server.length + 1)}` : rawName,
      detail: { type: "unknown", input: cleanedInput, output: call.output },
      keepsTurnOpen: true,
    };
  }

  // 3. `update_steps` -> Paseo native Todo checklist
  if (rawName === "update_steps") {
    const parsed = UpdateStepsInputSchema.safeParse(call.input);
    if (parsed.success) {
      const items = parsed.data.steps.map((step, index) => ({
        id: String(index),
        text: step.title,
        completed: step.status === "done" || step.status === "completed" || step.status === "skipped",
        status:
          step.status === "done" || step.status === "completed" || step.status === "skipped"
            ? ("completed" as const)
            : step.status === "in_progress"
              ? ("in_progress" as const)
              : ("pending" as const),
      }));
      return {
        displayName: "update_steps",
        detail: {
          type: "plain_text",
          icon: "sparkles",
          label: `Updated checklist (${items.filter((i) => i.completed).length}/${items.length})`,
          text: parsed.data.steps.map((s) => `[${s.status}] ${s.title}`).join("\n"),
        },
        todoItem: {
          type: "todo",
          id: "agy-live-steps",
          items,
        },
        keepsTurnOpen: false,
      };
    }
  }

  // 4. `run_command`
  if (rawName === "run_command") {
    const input = ShellInputSchema.safeParse(call.input);
    if (input.success) {
      const out = ShellOutputSchema.safeParse(call.output);
      return {
        displayName: input.data.toolSummary ? `run_command · ${input.data.toolSummary}` : "run_command",
        detail: {
          type: "shell",
          command: input.data.CommandLine,
          output: out.success ? out.data.output : stringifyOutput(call.output) || undefined,
          exitCode: out.success ? out.data.exit_code : undefined,
        },
        keepsTurnOpen: input.data.IsDaemon !== true,
      };
    }
  }

  // 5. `edit_file` or ACP `kind === "edit" | "delete"` -> Paseo native Edit Diff card
  if (rawName === "edit_file" || call.kind === "edit" || call.kind === "delete") {
    const input = EditFileInputSchema.safeParse(call.input);
    const acpDiff = extractAcpDiffBlock(call.content);
    if (input.success) {
      const pairs =
        input.data.Edits && input.data.Edits.length > 0
          ? input.data.Edits
          : input.data.Target !== undefined && input.data.Replacement !== undefined
            ? [{ Target: input.data.Target, Replacement: input.data.Replacement }]
            : [];
      return {
        displayName: rawName === "edit_file" ? "edit_file" : rawName,
        detail: {
          type: "edit",
          filePath: input.data.Path,
          oldString: acpDiff?.oldString ?? (pairs.length === 1 ? pairs[0]!.Target : undefined),
          newString: acpDiff?.newString ?? (pairs.length === 1 ? pairs[0]!.Replacement : undefined),
          unifiedDiff: acpDiff?.unifiedDiff ?? (pairs.length > 1 ? buildUnifiedDiffPreview(pairs) : undefined),
        },
        mutatedFilePath: input.data.Path,
        artifactFeedbackRequest:
          input.data.ArtifactMetadata?.RequestFeedback === true
            ? {
                filePath: input.data.Path,
                summary: input.data.ArtifactMetadata.Summary,
              }
            : undefined,
        keepsTurnOpen: true,
      };
    }
    const fallbackPath = acpDiff?.path ?? call.locations[0];
    if (fallbackPath) {
      return {
        displayName: rawName,
        detail: {
          type: "edit",
          filePath: fallbackPath,
          oldString: acpDiff?.oldString,
          newString: acpDiff?.newString,
          unifiedDiff: acpDiff?.unifiedDiff,
        },
        mutatedFilePath: fallbackPath,
        keepsTurnOpen: true,
      };
    }
  }

  // 6. `write_file`
  if (rawName === "write_file") {
    const input = WriteFileInputSchema.safeParse(call.input);
    if (input.success) {
      return {
        displayName: input.data.ArtifactMetadata ? "write_file · Artifact" : "write_file",
        detail: {
          type: "write",
          filePath: input.data.Path,
          content: input.data.Content,
        },
        mutatedFilePath: input.data.Path,
        artifactFeedbackRequest:
          input.data.ArtifactMetadata?.RequestFeedback === true
            ? {
                filePath: input.data.Path,
                summary: input.data.ArtifactMetadata.Summary,
              }
            : undefined,
        keepsTurnOpen: true,
      };
    }
    if (call.locations[0]) {
      return {
        displayName: "write_file",
        detail: {
          type: "write",
          filePath: call.locations[0],
        },
        mutatedFilePath: call.locations[0],
        keepsTurnOpen: true,
      };
    }
  }

  // 7. `search_web` & file search tools
  if (rawName === "search_web") {
    const input = WebSearchInputSchema.safeParse(call.input);
    if (input.success) {
      return {
        displayName: "search_web",
        detail: {
          type: "search",
          toolName: "web_search",
          query: input.data.domain ? `${input.data.query} (site:${input.data.domain})` : input.data.query,
          content: stringifyOutput(call.output) || undefined,
        },
        keepsTurnOpen: true,
      };
    }
  }

  if (rawName === "grep_search" || rawName === "find_by_name") {
    const input = GrepInputSchema.safeParse(call.input);
    const query = input.data?.Query ?? input.data?.Pattern ?? call.title;
    return {
      displayName: rawName,
      detail: {
        type: "search",
        toolName: rawName === "find_by_name" ? "glob" : "grep",
        query,
        content: stringifyOutput(call.output) || undefined,
      },
      keepsTurnOpen: true,
    };
  }

  // 8. `invoke_subagent` -> Paseo native Subagent card
  if (rawName === "invoke_subagent") {
    const input = SubagentInputSchema.safeParse(call.input);
    const childSessionId = extractSubagentConversationId(call.output);
    const role = input.data?.Role ?? "Subagent";
    const typeName = input.data?.TypeName ?? "self";
    const prompt = input.data?.Prompt ?? "";
    return {
      displayName: `invoke_subagent · ${role}`,
      detail: {
        type: "sub_agent",
        subAgentType: typeName,
        description: role,
        childSessionId,
        log: stringifyOutput(call.output) || prompt,
      },
      spawnedSubagent: {
        conversationId: childSessionId,
        role,
        typeName,
        prompt,
      },
      keepsTurnOpen: true,
    };
  }

  // 9. `ask_question`
  if (rawName === "ask_question") {
    const input = AskQuestionInputSchema.safeParse(call.input);
    if (input.success) {
      return {
        displayName: "ask_question",
        detail: {
          type: "plain_text",
          icon: "sparkles",
          label: input.data.questions.map((q) => q.question).join(" / "),
          text: input.data.questions
            .map((q, idx) => `${idx + 1}. ${q.question}\n   ${q.options.join(" | ")}`)
            .join("\n"),
        },
        askedQuestions: input.data.questions,
        keepsTurnOpen: true,
      };
    }
  }

  // 10. `schedule`
  if (rawName === "schedule") {
    const input = ScheduleInputSchema.safeParse(call.input);
    if (input.success) {
      const recurring = Boolean(input.data.CronExpression?.trim());
      return {
        displayName: recurring ? `schedule · ${input.data.CronExpression}` : "schedule · timer",
        detail: {
          type: "plain_text",
          icon: "sparkles",
          label: input.data.CronExpression
            ? `Cron ${input.data.CronExpression}`
            : `Timer ${input.data.DurationSeconds ?? 0}s`,
          text: input.data.Prompt,
        },
        keepsTurnOpen: !recurring && input.data.IsDaemon !== true,
      };
    }
  }

  // 11. `read_file` or ACP `kind === "read"`
  if (rawName === "read_file" || call.kind === "read") {
    const input = ReadFileInputSchema.safeParse(call.input);
    const filePath = call.locations[0] ?? input.data?.Path;
    if (filePath) {
      const offset = input.data?.StartLine;
      const end = input.data?.EndLine;
      return {
        displayName: "read_file",
        detail: {
          type: "read",
          filePath,
          offset,
          limit: offset !== undefined && end !== undefined && end >= offset ? end - offset + 1 : undefined,
          content: stringifyOutput(call.output) || undefined,
        },
        keepsTurnOpen: true,
      };
    }
  }

  // 12. `swarm` / `run_workflow` / `send_message`
  if (rawName === "swarm" || rawName === "run_workflow" || rawName === "send_message") {
    return {
      displayName: rawName,
      detail: {
        type: "plain_text",
        icon: "bot",
        label: call.title || rawName,
        text: stringifyOutput(call.output) || JSON.stringify(call.input, null, 2),
      },
      keepsTurnOpen: true,
    };
  }

  return {
    displayName: rawName,
    detail: {
      type: "unknown",
      input: call.input,
      output: call.output,
    },
    keepsTurnOpen: true,
  };
}
