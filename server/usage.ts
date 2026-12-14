import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import {
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import {
  PLUGIN_ID,
  PROVIDER_ID,
  USAGE_SOURCE_ID,
  type AntigravityProSettings,
} from "../shared/contracts.js";
import {
  isVersionAtLeast,
  parseSemverTriplet,
  readAgyVersion,
  resolveAgyRuntime,
} from "./agy-binary.js";
import { getLastAntigravityTurnCompletedAt } from "./session-registry.js";

const UsageInputSchema = z.object({ login: z.literal("default") }).strict();

const QuotaBucketSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  window: z.string().optional(),
  remaining_fraction: z.number().min(0).max(1).nullish(),
  reset_time: z.string().nullish(),
  disabled: z.boolean().optional(),
});

const QuotaGroupSchema = z.object({
  name: z.string().min(1),
  buckets: z.array(QuotaBucketSchema),
});

const AgyUsageCommandOutputSchema = z.object({
  status: z.literal("SUCCESS"),
  num_turns: z.literal(0),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z.array(QuotaGroupSchema),
    }),
  }),
});

const PersistedUsageCacheSchema = z.object({
  fetchedAtMs: z.number(),
  expiresAtMs: z.number(),
  report: z.unknown(),
});

const MIN_AUTO_REFRESH_MS = 5 * 60 * 1_000;
const POST_TURN_COOLDOWN_MS = 5 * 60 * 1_000;
const FAILURE_COOLDOWN_MS = 5 * 60 * 1_000;
const MAX_JITTER_MS = 90 * 1_000;
const USAGE_CLI_TIMEOUT_MS = 14_000;
const MIN_USAGE_AGY_VERSION = [1, 1, 11] as const;

const PERIOD_MAP = new Map([
  ["5h", { label: "5h", shortLabel: "5h", seconds: 5 * 60 * 60, order: 0 }],
  ["weekly", { label: "Weekly", shortLabel: "wk", seconds: 7 * 24 * 60 * 60, order: 1 }],
]);

function classifyGroup(group: z.infer<typeof QuotaGroupSchema>): {
  name: string;
  shortPrefix: string;
  order: number;
} {
  const ids = group.buckets.map((b) => b.id);
  if (ids.some((id) => /^gemini-(5h|weekly)$/.test(id))) {
    return { name: "Gemini", shortPrefix: "G", order: 0 };
  }
  if (ids.some((id) => /^3p-(5h|weekly)$/.test(id))) {
    return { name: "Claude & GPT", shortPrefix: "C", order: 1 };
  }
  const combined = `${group.name} ${ids.join(" ")}`;
  if (/\bneon\b/i.test(combined)) return { name: "Neon", shortPrefix: "N", order: 2 };
  if (/\bargon\b/i.test(combined)) return { name: "Argon", shortPrefix: "A", order: 3 };
  if (/\bcarbon\b/i.test(combined)) return { name: "Carbon", shortPrefix: "Cb", order: 4 };
  if (/\bhydrogen\b/i.test(combined)) return { name: "Hydrogen", shortPrefix: "H", order: 5 };
  return { name: group.name, shortPrefix: group.name.slice(0, 3), order: 6 };
}

function classifyPeriod(bucket: z.infer<typeof QuotaBucketSchema>) {
  const explicit = PERIOD_MAP.get(bucket.window?.trim().toLowerCase() ?? "");
  if (explicit) return explicit;
  if (/(?:^|[-_])5h(?:$|[-_])/i.test(bucket.id)) return PERIOD_MAP.get("5h");
  if (/weekly/i.test(bucket.id)) return PERIOD_MAP.get("weekly");
  return undefined;
}

export function parseAgyUsageJson(stdout: string, observedAtIso = new Date().toISOString()): UsageReport {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(stdout);
  } catch {
    return { status: "error", error: "Antigravity CLI did not return valid JSON for /usage." };
  }

  const parsed = AgyUsageCommandOutputSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      status: "error",
      error: "Antigravity CLI did not return a valid quota report. Verify 'agy login' on the host.",
    };
  }

  const sortedGroups = parsed.data.command.data.groups
    .map((group) => ({ group, ...classifyGroup(group) }))
    .sort((a, b) => a.order - b.order);

  const windows = new Map<string, UsageWindow>();
  const multiGroup = sortedGroups.length > 1;
  let summaryCount = 0;

  for (const { group, name, shortPrefix } of sortedGroups) {
    const sortedBuckets = group.buckets
      .map((bucket) => ({ bucket, period: classifyPeriod(bucket) }))
      .sort((a, b) => (a.period?.order ?? 2) - (b.period?.order ?? 2));

    for (const { bucket, period } of sortedBuckets) {
      if (bucket.disabled || windows.has(bucket.id)) continue;
      const usedPct =
        bucket.remaining_fraction == null ? null : Math.max(0, Math.min(100, (1 - bucket.remaining_fraction) * 100));
      const resetMs = Date.parse(bucket.reset_time ?? "");
      // Keep default sidebar summary to at most 2 compact windows so Paseo's
      // `choosePinnedUsageLayout` has room to render horizontal progress meters.
      const includeInSummary = usedPct !== null && summaryCount < 2;
      if (includeInSummary) summaryCount += 1;
      const shortLabel = period
        ? multiGroup
          ? `${shortPrefix} ${period.shortLabel}`
          : period.shortLabel
        : shortPrefix;
      windows.set(
        bucket.id,
        windowFromUsedPct({
          id: bucket.id,
          label: `${name} · ${period?.label ?? bucket.name}`,
          shortLabel,
          summary: includeInSummary,
          utilizationPct: usedPct,
          resetsAt: resetMs > 0 ? new Date(resetMs).toISOString() : null,
          ...(period ? { durationSeconds: period.seconds } : {}),
          tone: toneFromUsedPct(usedPct),
        }),
      );
    }
  }

  if (![...windows.values()].some((w) => w.usedPct !== null && w.usedPct !== undefined)) {
    return unavailable({
      kind: "no_quota",
      detail: "Antigravity CLI reported no active quota windows for this login.",
    });
  }

  return {
    status: "available",
    observedAt: observedAtIso,
    windows: [...windows.values()],
  };
}

function defaultCacheFilePath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", PLUGIN_ID, "usage-cache.json");
}

export interface SafeUsageController {
  registration: UsageSourceRegistration;
  notifyTurnCompleted(): void;
}

/**
 * Anti-risk-control dynamic usage source:
 * - Zero direct OAuth token access, zero direct Google HTTP calls, zero 24/7 idle background timers.
 * - Piggybacks on Paseo's active client polling (`usage.list_reports`) + post-turn activity signal.
 * - Enforces jittered >=5-60m auto TTL, 5m post-turn cooldown, 5m failure cooldown, single-flight lock,
 *   and disk-persisted cache so plugin reloads or daemon restarts never re-hit `agy -p /usage`.
 */
export function createSafeAntigravityUsageController(options: {
  getSettings: () => AntigravityProSettings;
  waitForSettings?: () => Promise<void>;
  cacheFilePath?: string;
  now?: () => number;
  jitterMs?: () => number;
  executeCliUsage?: () => Promise<string>;
  checkBinaryInstalled?: () => Promise<boolean>;
}): SafeUsageController {
  const now = options.now ?? Date.now;
  const jitterMs = options.jitterMs ?? (() => Math.floor(Math.random() * MAX_JITTER_MS));
  const waitForSettings = options.waitForSettings ?? (() => Promise.resolve());
  const cacheFile = options.cacheFilePath ?? defaultCacheFilePath();

  let memoryCache: {
    fetchedAtMs: number;
    expiresAtMs: number;
    report: UsageReport;
  } | null = null;
  let diskCachePromise: Promise<void> | null = null;
  let inFlight: Promise<UsageReport> | null = null;
  let lastTurnSignalMs = 0;

  function loadDiskCacheOnce(): Promise<void> {
    if (diskCachePromise) return diskCachePromise;
    diskCachePromise = (async () => {
      try {
        const raw = await readFile(cacheFile, "utf8");
        const parsed = PersistedUsageCacheSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) return;
        const rep = parsed.data.report as UsageReport;
        if (rep && typeof rep === "object" && "status" in rep && !memoryCache) {
          memoryCache = {
            fetchedAtMs: parsed.data.fetchedAtMs,
            expiresAtMs: parsed.data.expiresAtMs,
            report: rep,
          };
        }
      } catch {
        // No disk cache yet.
      }
    })();
    return diskCachePromise;
  }

  async function saveDiskCache(entry: {
    fetchedAtMs: number;
    expiresAtMs: number;
    report: UsageReport;
  }): Promise<void> {
    try {
      await mkdir(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
      await writeFile(cacheFile, JSON.stringify(entry), { encoding: "utf8", mode: 0o600 });
    } catch {
      // Non-fatal if disk cache directory is read-only.
    }
  }

  async function defaultExecuteCliUsage(): Promise<string> {
    const settings = options.getSettings();
    const resolved = await resolveAgyRuntime({ preferredPath: settings.agyPath });
    const ver = await readAgyVersion(resolved);
    const triplet = ver ? parseSemverTriplet(ver) : null;
    if (triplet && !isVersionAtLeast(triplet, MIN_USAGE_AGY_VERSION)) {
      throw new Error("Antigravity CLI 1.1.11+ is required for non-interactive /usage.");
    }
    const { stdout } = await execCommand(
      resolved.binary,
      [
        ...resolved.prefixArgs,
        "-p",
        "/usage",
        "--output-format",
        "json",
        "--settings",
        '{"disableSlashCommands":false}',
      ],
      {
        env: resolved.env,
        timeout: USAGE_CLI_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
      },
    );
    return stdout;
  }

  async function defaultCheckBinary(): Promise<boolean> {
    const settings = options.getSettings();
    const resolved = await resolveAgyRuntime({ preferredPath: settings.agyPath }).catch(() => null);
    return resolved !== null;
  }

  const runCli = options.executeCliUsage ?? defaultExecuteCliUsage;
  const checkBinary = options.checkBinaryInstalled ?? defaultCheckBinary;

  function isCacheStillFresh(currentMs: number): boolean {
    if (!memoryCache) return false;
    const latestTurnMs = Math.max(lastTurnSignalMs, getLastAntigravityTurnCompletedAt());

    // If a turn completed AFTER our cached reading AND at least 5 minutes passed since last fetch,
    // allow dynamic post-turn refresh before the full 10m window expires!
    if (
      memoryCache.report.status === "available" &&
      latestTurnMs > memoryCache.fetchedAtMs &&
      currentMs - memoryCache.fetchedAtMs >= POST_TURN_COOLDOWN_MS
    ) {
      return false;
    }

    return currentMs < memoryCache.expiresAtMs;
  }

  async function fetchFreshReport(): Promise<UsageReport> {
    const startedMs = now();
    let report: UsageReport;
    try {
      const stdout = await runCli();
      report = parseAgyUsageJson(stdout, new Date(startedMs).toISOString());
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/authentication required|not logged in|not signed in|sign in to continue/i.test(msg)) {
        report = { status: "error", error: "Sign in using 'agy login' on the Paseo host, then retry." };
      } else if (/timed out/i.test(msg)) {
        report = { status: "error", error: "Antigravity CLI /usage timed out." };
      } else {
        report = {
          status: "error",
          error: "Antigravity CLI /usage failed. Verify 'agy -p /usage' on the host.",
        };
      }
    }

    const completedMs = now();
    const configuredMinutes = Math.max(5, options.getSettings().usageRefreshMinutes || 10);
    const successTtlMs = Math.max(MIN_AUTO_REFRESH_MS, configuredMinutes * 60_000) + jitterMs();
    const ttlMs = report.status === "available" ? successTtlMs : FAILURE_COOLDOWN_MS;

    const entry = {
      fetchedAtMs: completedMs,
      expiresAtMs: completedMs + ttlMs,
      report,
    };
    memoryCache = entry;
    await saveDiskCache(entry);
    return report;
  }

  async function getOrFetchReport(): Promise<UsageReport> {
    await loadDiskCacheOnce();
    const currentMs = now();
    if (isCacheStillFresh(currentMs) && memoryCache) {
      return memoryCache.report;
    }
    if (!inFlight) {
      inFlight = fetchFreshReport().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  }

  return {
    notifyTurnCompleted() {
      lastTurnSignalMs = now();
      // Warm cache gently in background ONLY after settings load and post-turn cooldown (5m) elapses.
      void (async () => {
        await waitForSettings();
        if (!options.getSettings().enableUsageSource) return;
        await loadDiskCacheOnce();
        const currentMs = now();
        if (!memoryCache || currentMs - memoryCache.fetchedAtMs >= POST_TURN_COOLDOWN_MS) {
          await getOrFetchReport().catch(() => undefined);
        }
      })();
    },

    registration: {
      id: USAGE_SOURCE_ID,
      label: "Antigravity Pro",
      icon: "icon.svg",
      providers: [PROVIDER_ID, "antigravity"],
      input: UsageInputSchema,

      async discover(scope: UsageScope): Promise<UsageAccount[]> {
        await waitForSettings();
        if (!options.getSettings().enableUsageSource) return [];
        if (scope.kind !== "global") return [];
        if (!(await checkBinary())) return [];
        return [
          {
            key: "agy-pro-local-default",
            harness: "agy",
            provider: PROVIDER_ID,
            input: { login: "default" },
          },
        ];
      },

      async fetch(input: unknown): Promise<UsageReport> {
        await waitForSettings();
        if (!options.getSettings().enableUsageSource) {
          return unavailable({
            kind: "no_quota",
            detail: "Antigravity quota reporting is disabled in Antigravity Pro settings.",
          });
        }
        if (!UsageInputSchema.safeParse(input).success) {
          return { status: "error", error: "Invalid Antigravity usage account input." };
        }
        return getOrFetchReport();
      },
    },
  };
}
