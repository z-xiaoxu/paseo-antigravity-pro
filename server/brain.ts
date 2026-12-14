import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { BrainArtifact, BrainSubagent } from "../shared/contracts.js";
import { resolveAgentConversationId } from "./session-registry.js";

const MAX_ARTIFACT_READ_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_READ_BYTES = 1024 * 1024;
const SAFE_SEGMENT_REGEX = /^[A-Za-z0-9._-]+$/;
const UUID_REGEX = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

function defaultBrainRoot(): string {
  return path.join(homedir(), ".gemini", "antigravity-cli", "brain");
}

function resolveSafeChildDir(root: string, id: string): string | null {
  if (!SAFE_SEGMENT_REGEX.test(id) || id.includes("..")) return null;
  const base = path.resolve(root);
  const resolved = path.resolve(base, id);
  const rel = path.relative(base, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return resolved;
}

function unwrapJsonString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Return raw string if not double-encoded JSON.
    }
  }
  return value;
}

function extractMarkdownTitleAndPreview(fileName: string, content: string): {
  title: string;
  preview: string;
} {
  const lines = content.split(/\r?\n/);
  let title = fileName.replace(/\.md$/i, "");
  const previewParts: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("# ")) {
      title = line.slice(2).trim() || title;
      continue;
    }
    if (line.startsWith("#") || line.startsWith("```") || line.startsWith("---")) {
      continue;
    }
    previewParts.push(line.replace(/^[>*+-]\s+/, ""));
    if (previewParts.join(" ").length >= 160) break;
  }

  return {
    title,
    preview: previewParts.join(" ").slice(0, 180) || "No text preview",
  };
}

export async function readBrainArtifactsForAgent(
  agentId: string,
  brainRoot = defaultBrainRoot(),
): Promise<{
  conversationId: string | null;
  brainDir: string | null;
  artifacts: BrainArtifact[];
}> {
  const { conversationId } = await resolveAgentConversationId(agentId);
  if (!conversationId) {
    return { conversationId: null, brainDir: null, artifacts: [] };
  }

  const brainDir = resolveSafeChildDir(brainRoot, conversationId);
  if (!brainDir) {
    return { conversationId: null, brainDir: null, artifacts: [] };
  }

  let entries;
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch {
    return { conversationId, brainDir, artifacts: [] };
  }

  const artifacts: BrainArtifact[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith(".")) continue;
    if (!entry.name.toLowerCase().endsWith(".md")) continue;

    const fullPath = path.join(brainDir, entry.name);
    try {
      const info = await stat(fullPath);
      const rawBuf = await readFile(fullPath);
      const sliced =
        rawBuf.byteLength > MAX_ARTIFACT_READ_BYTES
          ? `${rawBuf.subarray(0, MAX_ARTIFACT_READ_BYTES).toString("utf8")}\n\n*(Truncated at 256 KB)*`
          : rawBuf.toString("utf8");
      const { title, preview } = extractMarkdownTitleAndPreview(entry.name, sliced);
      artifacts.push({
        name: entry.name,
        path: fullPath,
        sizeBytes: info.size,
        updatedAt: info.mtime.toISOString(),
        title,
        preview,
        content: sliced,
      });
    } catch {
      // Skip unreadable file.
    }
  }

  artifacts.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return { conversationId, brainDir, artifacts };
}

interface DiscoveredSubagentInvocation {
  conversationId?: string;
  role: string;
  typeName: string;
  promptPreview: string;
}

function parseInvokeSubagentArgs(args: unknown): DiscoveredSubagentInvocation | null {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return null;
  const rec = args as Record<string, unknown>;
  const role = unwrapJsonString(rec.Role ?? rec.role);
  const typeName = unwrapJsonString(rec.TypeName ?? rec.typeName);
  const prompt = unwrapJsonString(rec.Prompt ?? rec.prompt) ?? "";
  if (!role && !typeName) return null;
  return {
    role: role || "Subagent",
    typeName: typeName || "self",
    promptPreview: prompt.replace(/\s+/g, " ").trim().slice(0, 240),
  };
}

export function parseSubagentsFromTranscriptJsonl(
  jsonlContent: string,
  parentConversationId: string,
): DiscoveredSubagentInvocation[] {
  const invocations: DiscoveredSubagentInvocation[] = [];
  const seenIds = new Set<string>();
  const pendingWithoutId: DiscoveredSubagentInvocation[] = [];
  const parentLower = parentConversationId.toLowerCase();

  for (const rawLine of jsonlContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    let parsed: Record<string, unknown> | null = null;
    try {
      const obj = JSON.parse(line);
      if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }

    if (parsed) {
      // 1. Real agy transcript format: PLANNER_RESPONSE with `tool_calls: [{ name: "invoke_subagent", args: {...} }]`
      const toolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
      for (const tc of toolCalls) {
        if (typeof tc !== "object" || tc === null) continue;
        const tcRec = tc as Record<string, unknown>;
        if (tcRec.name !== "invoke_subagent") continue;
        const entry = parseInvokeSubagentArgs(tcRec.args ?? tcRec.arguments ?? tcRec.input);
        if (entry) {
          pendingWithoutId.push(entry);
          invocations.push(entry);
        }
      }

      // 2. Also support simple/test format `{ tool: "invoke_subagent", args: {...} }`
      if (parsed.tool === "invoke_subagent" || parsed.name === "invoke_subagent") {
        const entry = parseInvokeSubagentArgs(parsed.args ?? parsed.arguments ?? parsed.input);
        if (entry) {
          pendingWithoutId.push(entry);
          invocations.push(entry);
        }
      }

      // 3. Match child conversationId strictly on tool result / subagent creation responses
      if (pendingWithoutId.length > 0) {
        const stepType = typeof parsed.type === "string" ? parsed.type : "";
        const isToolResult =
          stepType === "GENERIC" ||
          stepType === "TOOL_RESULT" ||
          parsed.tool === "invoke_subagent" ||
          typeof parsed.result === "string" ||
          typeof parsed.output === "string";

        if (isToolResult) {
          const textBlob = [
            typeof parsed.content === "string" ? parsed.content : "",
            typeof parsed.result === "string" ? parsed.result : "",
            typeof parsed.output === "string" ? parsed.output : "",
          ].join("\n");

          if (/conversationId|Created the following subagent/i.test(textBlob)) {
            for (const match of textBlob.matchAll(UUID_REGEX)) {
              const uuid = match[1]!.toLowerCase();
              if (uuid === parentLower || seenIds.has(uuid)) continue;
              const target = pendingWithoutId.shift();
              if (target) {
                target.conversationId = uuid;
                seenIds.add(uuid);
              }
              if (pendingWithoutId.length === 0) break;
            }
          }
        }
      }
      continue;
    }

    // Fallback for truncated JSON line when reading tail of large transcripts
    if (line.includes("invoke_subagent")) {
      const roleMatch = /"Role"\s*:\s*"(?:\\")?([^"\\]+)/.exec(line);
      const typeMatch = /"TypeName"\s*:\s*"(?:\\")?([^"\\]+)/.exec(line);
      const promptMatch = /"Prompt"\s*:\s*"(?:\\")?([^"\\]{1,240})/.exec(line);
      if (roleMatch || typeMatch) {
        const entry: DiscoveredSubagentInvocation = {
          role: roleMatch?.[1] ?? "Subagent",
          typeName: typeMatch?.[1] ?? "self",
          promptPreview: (promptMatch?.[1] ?? "").replace(/\\n/g, " ").trim(),
        };
        pendingWithoutId.push(entry);
        invocations.push(entry);
      }
    }
  }

  return invocations;
}

async function summarizeChildBrain(
  childId: string,
  brainRoot: string,
): Promise<{
  status: "running" | "completed" | "unknown";
  updatedAt: string | null;
  lastOutputPreview: string;
  stepCount: number;
}> {
  const childDir = resolveSafeChildDir(brainRoot, childId);
  if (!childDir) {
    return {
      status: "unknown",
      updatedAt: null,
      lastOutputPreview: "Invalid subagent conversation ID",
      stepCount: 0,
    };
  }
  const transcriptPath = path.join(childDir, ".system_generated", "logs", "transcript.jsonl");
  try {
    const info = await stat(transcriptPath);
    const buf = await readFile(transcriptPath);
    const text =
      buf.byteLength > MAX_TRANSCRIPT_READ_BYTES
        ? buf.subarray(buf.byteLength - MAX_TRANSCRIPT_READ_BYTES).toString("utf8")
        : buf.toString("utf8");
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const ageMs = Date.now() - info.mtimeMs;

    let lastParsed: Record<string, unknown> | null = null;
    let lastPreview = "";

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const obj = JSON.parse(lines[i]!);
        if (typeof obj !== "object" || obj === null || Array.isArray(obj)) continue;
        const rec = obj as Record<string, unknown>;
        if (!lastParsed) lastParsed = rec;
        if (!lastPreview) {
          const candidate =
            (typeof rec.content === "string" && rec.content.trim()) ||
            (typeof rec.text === "string" && rec.text.trim()) ||
            (typeof rec.thinking === "string" && rec.thinking.trim()) ||
            "";
          if (candidate.length >= 4 && rec.type !== "USER_INPUT") {
            lastPreview = candidate.replace(/\s+/g, " ").slice(0, 220);
          }
        }
        if (lastParsed && lastPreview) break;
      } catch {
        // Ignore partial line at truncated buffer start.
      }
    }

    const lastType = typeof lastParsed?.type === "string" ? lastParsed.type : "";
    const lastStatus = typeof lastParsed?.status === "string" ? lastParsed.status : "";
    const hasPendingToolCalls = Array.isArray(lastParsed?.tool_calls) && lastParsed.tool_calls.length > 0;
    const finishedPlannerReply =
      lastType === "PLANNER_RESPONSE" && lastStatus === "DONE" && !hasPendingToolCalls;
    const explicitStop = Boolean(lastParsed && "stop_reason" in lastParsed);
    const looksActive = !finishedPlannerReply && !explicitStop && ageMs < 45_000;

    return {
      status: looksActive ? "running" : "completed",
      updatedAt: info.mtime.toISOString(),
      lastOutputPreview: lastPreview || `${lines.length} transcript events recorded`,
      stepCount: lines.length,
    };
  } catch {
    return {
      status: "unknown",
      updatedAt: null,
      lastOutputPreview: "Waiting for subagent transcript...",
      stepCount: 0,
    };
  }
}

export async function readBrainSubagentsForAgent(
  agentId: string,
  brainRoot = defaultBrainRoot(),
): Promise<{
  conversationId: string | null;
  subagents: BrainSubagent[];
}> {
  const { conversationId } = await resolveAgentConversationId(agentId);
  if (!conversationId) {
    return { conversationId: null, subagents: [] };
  }

  const parentDir = resolveSafeChildDir(brainRoot, conversationId);
  if (!parentDir) {
    return { conversationId: null, subagents: [] };
  }

  const transcriptPath = path.join(parentDir, ".system_generated", "logs", "transcript.jsonl");

  let rawText = "";
  try {
    const buf = await readFile(transcriptPath);
    rawText =
      buf.byteLength > MAX_TRANSCRIPT_READ_BYTES
        ? buf.subarray(buf.byteLength - MAX_TRANSCRIPT_READ_BYTES).toString("utf8")
        : buf.toString("utf8");
  } catch {
    return { conversationId, subagents: [] };
  }

  const discovered = parseSubagentsFromTranscriptJsonl(rawText, conversationId);
  const subagents: BrainSubagent[] = [];

  for (const [idx, item] of discovered.entries()) {
    const childId = item.conversationId ?? `pending-${idx + 1}`;
    const summary = item.conversationId
      ? await summarizeChildBrain(item.conversationId, brainRoot)
      : {
          status: "running" as const,
          updatedAt: null,
          lastOutputPreview: "Launching subagent...",
          stepCount: 0,
        };

    subagents.push({
      conversationId: childId,
      role: item.role,
      typeName: item.typeName,
      promptPreview: item.promptPreview,
      ...summary,
    });
  }

  return { conversationId, subagents };
}
