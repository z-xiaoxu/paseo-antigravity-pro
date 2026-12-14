import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { BrainArtifact, BrainSubagent } from "../shared/contracts.js";
import { resolveAgentConversationId } from "./session-registry.js";

const MAX_ARTIFACT_READ_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_READ_BYTES = 1024 * 1024;

function defaultBrainRoot(): string {
  return path.join(homedir(), ".gemini", "antigravity-cli", "brain");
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

  const brainDir = path.join(brainRoot, conversationId);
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

const UUID_REGEX = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

export function parseSubagentsFromTranscriptJsonl(
  jsonlContent: string,
  parentConversationId: string,
): DiscoveredSubagentInvocation[] {
  const invocations: DiscoveredSubagentInvocation[] = [];
  const seenIds = new Set<string>();
  const pendingWithoutId: DiscoveredSubagentInvocation[] = [];

  for (const line of jsonlContent.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!line.includes("invoke_subagent") && pendingWithoutId.length === 0) continue;

    // Match explicit `invoke_subagent` arguments anywhere in the compact transcript line
    if (line.includes("invoke_subagent")) {
      const roleMatch = /"Role"\s*:\s*"([^"]+)"/.exec(line);
      const typeMatch = /"TypeName"\s*:\s*"([^"]+)"/.exec(line);
      const promptMatch = /"Prompt"\s*:\s*"([^"]{1,240})/.exec(line);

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

    // Match returned child `conversationId` in tool response lines
    if (pendingWithoutId.length > 0 && /conversation/i.test(line)) {
      for (const match of line.matchAll(UUID_REGEX)) {
        const uuid = match[1]!.toLowerCase();
        if (uuid === parentConversationId.toLowerCase() || seenIds.has(uuid)) continue;
        const target = pendingWithoutId.shift();
        if (target) {
          target.conversationId = uuid;
          seenIds.add(uuid);
        }
        break;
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
  const transcriptPath = path.join(
    brainRoot,
    childId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  try {
    const info = await stat(transcriptPath);
    const buf = await readFile(transcriptPath);
    const text =
      buf.byteLength > MAX_TRANSCRIPT_READ_BYTES
        ? buf.subarray(buf.byteLength - MAX_TRANSCRIPT_READ_BYTES).toString("utf8")
        : buf.toString("utf8");
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const ageMs = Date.now() - info.mtimeMs;
    const lastLine = lines[lines.length - 1] ?? "";
    const looksActive = ageMs < 45_000 && !lastLine.includes('"stop_reason"');

    let lastPreview = "";
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const textMatch = /"text"\s*:\s*"([^"]{8,220})/.exec(lines[i]!);
      if (textMatch?.[1]) {
        lastPreview = textMatch[1].replace(/\\n/g, " ").trim();
        break;
      }
    }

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

  const transcriptPath = path.join(
    brainRoot,
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );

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
