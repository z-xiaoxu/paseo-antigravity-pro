import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

interface TrackedSessionInfo {
  nativeSessionId: string;
  cwd: string;
  updatedAt: number;
}

const byBoundarySession = new Map<string, TrackedSessionInfo>();
let lastCompletedAntigravityTurnAt = 0;

export function trackNativeAntigravitySession(boundarySessionId: string, nativeSessionId: string, cwd: string): void {
  byBoundarySession.set(boundarySessionId, {
    nativeSessionId,
    cwd,
    updatedAt: Date.now(),
  });
}

export function untrackNativeAntigravitySession(boundarySessionId: string): void {
  byBoundarySession.delete(boundarySessionId);
}

export function markAntigravityTurnCompleted(): void {
  lastCompletedAntigravityTurnAt = Date.now();
}

export function getLastAntigravityTurnCompletedAt(): number {
  return lastCompletedAntigravityTurnAt;
}

const SavedAgentPersistenceSchema = z.object({
  id: z.string(),
  cwd: z.string().optional(),
  persistence: z
    .object({
      sessionId: z.string().optional(),
      metadata: z
        .object({
          pluginProviderPersistence: z
            .object({
              data: z
                .object({
                  sessionId: z.string().optional(),
                  conversationId: z.string().optional(),
                })
                .optional(),
            })
            .optional(),
        })
        .optional(),
    })
    .nullish(),
});

const PluginPersistenceStringSchema = z.object({
  data: z
    .object({
      sessionId: z.string().optional(),
      conversationId: z.string().optional(),
    })
    .optional(),
});

function extractUuidFromPersistenceString(raw: string | undefined): string | null {
  if (!raw) return null;
  if (raw.startsWith("plugin:")) {
    try {
      const parsed = PluginPersistenceStringSchema.safeParse(JSON.parse(raw.slice("plugin:".length)));
      if (parsed.success) {
        const id = parsed.data.data?.sessionId ?? parsed.data.data?.conversationId;
        if (id) return id;
      }
    } catch {
      // Fall through to UUID regex.
    }
  }
  const uuidMatch = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(raw);
  return uuidMatch?.[1] ?? null;
}

const SAFE_ID_REGEX = /^[A-Za-z0-9._-]+$/;

/**
 * Resolves the native Antigravity `conversationId` (UUID under `~/.gemini/antigravity-cli/brain/`)
 * for any Paseo agent ID — works for both `antigravity-pro` and built-in `antigravity` agents.
 */
export async function resolveAgentConversationId(agentId: string): Promise<{
  conversationId: string | null;
  cwd: string | null;
}> {
  if (!SAFE_ID_REGEX.test(agentId) || agentId.includes("..")) {
    return { conversationId: null, cwd: null };
  }

  const direct = byBoundarySession.get(agentId);
  if (direct) {
    return { conversationId: direct.nativeSessionId, cwd: direct.cwd };
  }

  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  const agentsRoot = path.resolve(paseoHome, "agents");

  try {
    const workspaceDirs = await readdir(agentsRoot, { withFileTypes: true });
    for (const entry of workspaceDirs) {
      if (!entry.isDirectory()) continue;
      const candidateFile = path.resolve(agentsRoot, entry.name, `${agentId}.json`);
      const rel = path.relative(agentsRoot, candidateFile);
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      try {
        const raw = await readFile(candidateFile, "utf8");
        const parsed = SavedAgentPersistenceSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) continue;
        const metaData = parsed.data.persistence?.metadata?.pluginProviderPersistence?.data;
        const fromMeta = metaData?.sessionId ?? metaData?.conversationId;
        const fromSessionStr = extractUuidFromPersistenceString(parsed.data.persistence?.sessionId);
        return {
          conversationId: fromMeta ?? fromSessionStr ?? null,
          cwd: parsed.data.cwd ?? null,
        };
      } catch {
        // Not in this workspace bucket; continue scanning.
      }
    }
  } catch {
    // `~/.paseo/agents` does not exist or is unreadable.
  }

  return { conversationId: null, cwd: null };
}
