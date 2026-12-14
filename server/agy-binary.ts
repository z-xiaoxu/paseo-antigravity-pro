import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

export function resolveDefaultAgyCommandSync(): readonly [string, ...string[]] {
  const windows = process.platform === "win32";
  const filename = windows ? "agy.exe" : "agy";
  const home = homedir();
  const candidates: string[] = [];

  if (process.env.AGY_PATH?.trim()) {
    candidates.push(process.env.AGY_PATH.trim());
  }

  try {
    const paseoHome = process.env.PASEO_HOME?.trim() || path.join(home, ".paseo");
    const raw = readFileSync(path.join(paseoHome, "config.json"), "utf8");
    const parsed = PaseoAntigravityFallbackSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      const providers = parsed.data.agents?.providers ?? {};
      const cmd = providers["antigravity-pro"]?.command?.[0] ?? providers["antigravity"]?.command?.[0];
      if (cmd?.trim()) candidates.push(cmd.trim());
    }
  } catch {
    // Ignore missing config.json.
  }

  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const cleaned = dir.trim().replace(/^"(.*)"$/, "$1");
    if (cleaned) candidates.push(path.join(cleaned, filename));
  }
  candidates.push(path.join(home, ".local", "bin", filename));
  candidates.push(path.join(home, ".antigravity", "bin", filename));
  if (windows && process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "agy", "bin", filename));
  }

  for (const candidate of new Set(candidates)) {
    if (!path.isAbsolute(candidate)) continue;
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, windows ? constants.F_OK : constants.X_OK);
      return [candidate, "acp"];
    } catch {
      // Try next candidate.
    }
  }

  return ["agy", "acp"];
}

export const MIN_AGY_VERSION = [1, 5, 1] as const;
export const MIN_AGY_VERSION_LABEL = "1.5.1";

const PaseoAntigravityFallbackSchema = z.object({
  agents: z
    .object({
      providers: z
        .record(
          z.string(),
          z.object({
            command: z.array(z.string()).optional(),
            env: z.record(z.string(), z.string()).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

export interface ResolvedAgyRuntime {
  binary: string;
  prefixArgs: string[];
  env: Record<string, string>;
}

const versionCache = new Map<string, string>();

export async function readInheritedAntigravityConfig(): Promise<{
  command?: string[];
  env: Record<string, string>;
}> {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  const configPath = path.join(paseoHome, "config.json");
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = PaseoAntigravityFallbackSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return { env: {} };
    const providers = parsed.data.agents?.providers ?? {};
    const pro = providers["antigravity-pro"];
    const base = providers["antigravity"];
    return {
      command: pro?.command ?? base?.command,
      env: { ...(base?.env ?? {}), ...(pro?.env ?? {}) },
    };
  } catch {
    return { env: {} };
  }
}

export async function findAgyBinary(preferredPath?: string): Promise<string | null> {
  const windows = process.platform === "win32";
  const filename = windows ? "agy.exe" : "agy";
  const home = homedir();
  const inherited = await readInheritedAntigravityConfig();
  const inheritedCmd = inherited.command?.[0];

  const candidates: string[] = [];
  if (preferredPath?.trim()) candidates.push(preferredPath.trim());
  if (process.env.AGY_PATH?.trim()) candidates.push(process.env.AGY_PATH.trim());
  if (inheritedCmd?.trim()) candidates.push(inheritedCmd.trim());

  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const cleaned = dir.trim().replace(/^"(.*)"$/, "$1");
    if (cleaned) candidates.push(path.join(cleaned, filename));
  }
  candidates.push(path.join(home, ".local", "bin", filename));
  candidates.push(path.join(home, ".antigravity", "bin", filename));
  if (windows && process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "agy", "bin", filename));
  }

  for (const candidate of new Set(candidates)) {
    if (!path.isAbsolute(candidate)) continue;
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      await access(candidate, windows ? constants.F_OK : constants.X_OK);
      return candidate;
    } catch {
      // Check next candidate.
    }
  }
  return null;
}

export async function resolveAgyRuntime(options: {
  launch?: ProviderLaunch;
  preferredPath?: string;
  extraEnv?: Readonly<Record<string, string>>;
}): Promise<ResolvedAgyRuntime> {
  const inherited = await readInheritedAntigravityConfig();
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") baseEnv[k] = v;
  }
  Object.assign(baseEnv, inherited.env, options.launch?.env ?? {}, options.extraEnv ?? {});

  const preferred = options.preferredPath?.trim();
  if (preferred && path.isAbsolute(preferred)) {
    const windows = process.platform === "win32";
    try {
      const info = await stat(preferred);
      if (info.isFile()) {
        await access(preferred, windows ? constants.F_OK : constants.X_OK);
        return {
          binary: preferred,
          prefixArgs: [],
          env: baseEnv,
        };
      }
    } catch {
      // Fall through to launch / auto-detection.
    }
  }

  if (options.launch && path.isAbsolute(options.launch.command)) {
    const acpIdx = options.launch.args.indexOf("acp");
    const prefixArgs = acpIdx === -1 ? [...options.launch.args] : options.launch.args.slice(0, acpIdx);
    return {
      binary: options.launch.command,
      prefixArgs,
      env: baseEnv,
    };
  }

  const binary = await findAgyBinary(options.preferredPath);
  if (!binary) {
    throw new Error(
      `Antigravity CLI (agy) not found. Install Antigravity ${MIN_AGY_VERSION_LABEL}+ or set its path in plugin settings.`,
    );
  }
  return {
    binary,
    prefixArgs: [],
    env: baseEnv,
  };
}

export async function getBinaryFingerprint(binaryPath: string): Promise<string | null> {
  try {
    const info = await stat(binaryPath);
    return `${binaryPath}:${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

export async function readAgyVersion(
  runtime: Pick<ResolvedAgyRuntime, "binary" | "prefixArgs" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const fp = await getBinaryFingerprint(runtime.binary);
  if (fp && versionCache.has(fp)) {
    return versionCache.get(fp);
  }
  const { stdout } = await execCommand(runtime.binary, [...runtime.prefixArgs, "--version"], {
    env: runtime.env,
    timeout: 5_000,
    maxBuffer: 16 * 1024,
    signal,
  });
  const firstLine = stdout.trim().split("\n")[0]?.trim();
  const version = /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
  if (fp && version) {
    if (versionCache.size >= 16) versionCache.clear();
    versionCache.set(fp, version);
  }
  return version;
}

export function parseSemverTriplet(version: string): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (actual[i]! !== minimum[i]!) return actual[i]! > minimum[i]!;
  }
  return true;
}

export function describeSignIn(env: Readonly<Record<string, string>>): string {
  const sshVar = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].find((name) => Boolean(env[name]));
  return sshVar
    ? `SSH session: yes (${sshVar}) · token-file auth`
    : "SSH session: no · system keyring auth";
}
