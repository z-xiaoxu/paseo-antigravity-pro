import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseSubagentsFromTranscriptJsonl } from "../server/brain.js";
import { TurnFileSnapshotStore } from "../server/file-snapshots.js";
import { mapAntigravityToolCall } from "../server/tool-mapper.js";
import { createSafeAntigravityUsageController, parseAgyUsageJson } from "../server/usage.js";
import type { AntigravityProSettings } from "../shared/contracts.js";

const DEFAULT_SETTINGS: AntigravityProSettings = {
  agyPath: "",
  enableUsageSource: true,
  usageRefreshMinutes: 10,
  defaultSandbox: false,
  eagerMcpServers: "",
};

const SAMPLE_USAGE_JSON = JSON.stringify({
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini",
          buckets: [
            {
              id: "gemini-5h",
              name: "5h",
              window: "5h",
              remaining_fraction: 0.75,
              reset_time: "2026-12-14T16:00:00Z",
            },
            {
              id: "gemini-weekly",
              name: "Weekly",
              window: "weekly",
              remaining_fraction: 0.6,
              reset_time: "2026-12-20T00:00:00Z",
            },
          ],
        },
        {
          name: "Third Party",
          buckets: [
            {
              id: "3p-5h",
              name: "5h",
              window: "5h",
              remaining_fraction: 0.8,
              reset_time: "2026-12-14T16:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

describe("Safe dynamic quota usage source (anti-risk-control)", () => {
  it("parses official agy -p /usage JSON output into Paseo windows", () => {
    const report = parseAgyUsageJson(SAMPLE_USAGE_JSON, "2026-12-14T11:00:00.000Z");
    expect(report.status).toBe("available");
    if (report.status === "available") {
      expect(report.windows).toHaveLength(3);
      expect(report.windows[0]?.id).toBe("gemini-5h");
      expect(report.windows[0]?.shortLabel).toBe("G 5h");
      expect(report.windows[0]?.usedPct).toBeCloseTo(25, 1);
      expect(report.windows[2]?.label).toContain("Claude & GPT");
      expect(report.windows[2]?.shortLabel).toBe("C 5h");
      expect(report.windows.filter((w) => w.summary)).toHaveLength(2);
    }
  });

  it("enforces single-flight deduplication, disk cache across reloads, and 5m post-turn dynamic refresh", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "agy-pro-usage-test-"));
    const cacheFile = path.join(tmp, "usage-cache.json");
    let currentNow = 1_000_000;
    let cliCalls = 0;

    try {
      const controller1 = createSafeAntigravityUsageController({
        getSettings: () => DEFAULT_SETTINGS,
        cacheFilePath: cacheFile,
        now: () => currentNow,
        jitterMs: () => 30_000, // 10m + 30s TTL
        checkBinaryInstalled: async () => true,
        executeCliUsage: async () => {
          cliCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return SAMPLE_USAGE_JSON;
        },
      });

      // 1. Five concurrent refreshes share a single CLI execution
      const results = await Promise.all([
        controller1.registration.fetch({ login: "default" }),
        controller1.registration.fetch({ login: "default" }),
        controller1.registration.fetch({ login: "default" }),
        controller1.registration.fetch({ login: "default" }),
        controller1.registration.fetch({ login: "default" }),
      ]);
      expect(cliCalls).toBe(1);
      expect(results.every((r) => r.status === "available")).toBe(true);

      // 2. Simulating plugin reload (new controller instance) reads disk cache -> 0 extra CLI calls!
      currentNow += 60_000; // +1m
      const controller2 = createSafeAntigravityUsageController({
        getSettings: () => DEFAULT_SETTINGS,
        cacheFilePath: cacheFile,
        now: () => currentNow,
        jitterMs: () => 30_000,
        checkBinaryInstalled: async () => true,
        executeCliUsage: async () => {
          cliCalls += 1;
          return SAMPLE_USAGE_JSON;
        },
      });
      await controller2.registration.fetch({ login: "default" });
      expect(cliCalls).toBe(1);

      // 3. Turn completes at +2m -> still under 5m post-turn cooldown floor -> 0 extra CLI calls
      currentNow = 1_000_000 + 2 * 60_000;
      controller2.notifyTurnCompleted();
      await new Promise((r) => setTimeout(r, 20));
      await controller2.registration.fetch({ login: "default" });
      expect(cliCalls).toBe(1);

      // 4. At +5m 10s (after a completed turn), active poll refreshes dynamically before 10m30s TTL!
      currentNow = 1_000_000 + 5 * 60_000 + 10_000;
      await controller2.registration.fetch({ login: "default" });
      expect(cliCalls).toBe(2);

      // 5. Concurrent reload calls share loadDiskCacheOnce() without bypassing valid disk cache
      const controller3 = createSafeAntigravityUsageController({
        getSettings: () => DEFAULT_SETTINGS,
        cacheFilePath: cacheFile,
        now: () => currentNow + 10_000,
        jitterMs: () => 30_000,
        checkBinaryInstalled: async () => true,
        executeCliUsage: async () => {
          cliCalls += 1;
          return SAMPLE_USAGE_JSON;
        },
      });
      await Promise.all([
        controller3.registration.fetch({ login: "default" }),
        controller3.registration.fetch({ login: "default" }),
      ]);
      expect(cliCalls).toBe(2);

      // 6. Disabling enableUsageSource blocks direct fetch() as well as discover()
      const disabledController = createSafeAntigravityUsageController({
        getSettings: () => ({ ...DEFAULT_SETTINGS, enableUsageSource: false }),
        cacheFilePath: cacheFile,
        now: () => currentNow + 999_999,
        checkBinaryInstalled: async () => true,
        executeCliUsage: async () => {
          cliCalls += 1;
          return SAMPLE_USAGE_JSON;
        },
      });
      const disabledReport = await disabledController.registration.fetch({ login: "default" });
      expect(disabledReport.status).toBe("unavailable");
      expect(cliCalls).toBe(2);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Per-turn file snapshot rewind store", () => {
  it("restores modified and newly created files back to the target turn boundary", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "agy-pro-snap-test-"));
    try {
      const fileA = path.join(tmp, "a.ts");
      const fileB = path.join(tmp, "b.ts");
      await writeFile(fileA, "const a = 0;\n", "utf8");

      const store = new TurnFileSnapshotStore();

      // Turn 1 modifies a.ts -> a = 1
      await store.captureBeforeWrite(1, fileA, tmp);
      await writeFile(fileA, "const a = 1;\n", "utf8");

      // Turn 2 modifies a.ts -> a = 2 and creates b.ts
      await store.captureBeforeWrite(2, fileA, tmp);
      await writeFile(fileA, "const a = 2;\n", "utf8");
      await store.captureBeforeWrite(2, fileB, tmp);
      await writeFile(fileB, "export const b = true;\n", "utf8");

      // Turn 3 modifies a.ts -> a = 3
      await store.captureBeforeWrite(3, fileA, tmp);
      await writeFile(fileA, "const a = 3;\n", "utf8");

      // Rewind from Turn 2 -> keeps Turn 1 (`a = 1`) and removes `b.ts`
      const restored = await store.restoreFromTurn(2);
      expect(restored.sort()).toEqual([fileA, fileB].sort());
      expect(await readFile(fileA, "utf8")).toBe("const a = 1;\n");
      await expect(readFile(fileB, "utf8")).rejects.toThrow();

      // Rewind from Turn 1 -> restores original `a = 0`
      await store.restoreFromTurn(1);
      expect(await readFile(fileA, "utf8")).toBe("const a = 0;\n");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("ignores out-of-workspace paths and symlinks during captureBeforeWrite", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "agy-pro-snap-bounds-"));
    const workspace = path.join(parent, "ws");
    const outsideFile = path.join(parent, "outside.txt");
    const linkInside = path.join(workspace, "link.txt");
    try {
      await writeFile(outsideFile, "do not touch\n", "utf8");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(workspace, { recursive: true });
      await symlink(outsideFile, linkInside);

      const store = new TurnFileSnapshotStore();
      await store.captureBeforeWrite(1, outsideFile, workspace);
      await store.captureBeforeWrite(1, linkInside, workspace);
      const restored = await store.restoreFromTurn(1);
      expect(restored).toEqual([]);
      expect(await readFile(outsideFile, "utf8")).toBe("do not touch\n");
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

describe("Antigravity tool call & brain mapper", () => {
  it("maps edit_file, update_steps, invoke_subagent, Artifact feedback, and call_mcp_tool", () => {
    const edit = mapAntigravityToolCall(
      {
        id: "call-1",
        name: "edit_file",
        title: "edit_file",
        status: "completed",
        input: {
          Path: "/repo/main.go",
          Target: "old()",
          Replacement: "new()",
        },
        output: "Applied edit",
        locations: ["/repo/main.go"],
      },
      ["paseo"],
    );
    expect(edit.detail.type).toBe("edit");
    if (edit.detail.type === "edit") {
      expect(edit.detail.filePath).toBe("/repo/main.go");
      expect(edit.detail.oldString).toBe("old()");
      expect(edit.detail.newString).toBe("new()");
    }
    expect(edit.mutatedFilePath).toBe("/repo/main.go");

    const steps = mapAntigravityToolCall(
      {
        id: "call-2",
        name: "update_steps",
        title: "update_steps",
        status: "completed",
        input: {
          steps: [
            { title: "Probe ACP", status: "done" },
            { title: "Build plugin", status: "in_progress" },
          ],
        },
        output: "OK",
        locations: [],
      },
      [],
    );
    expect(steps.todoItem?.items).toHaveLength(2);
    expect(steps.todoItem?.items[0]?.completed).toBe(true);
    expect(steps.todoItem?.items[1]?.status).toBe("in_progress");

    const sub = mapAntigravityToolCall(
      {
        id: "call-3",
        name: "invoke_subagent",
        title: "invoke_subagent",
        status: "completed",
        input: {
          TypeName: "research",
          Role: "Protocol Researcher",
          Prompt: "Inspect ACP endpoints",
        },
        output: 'Subagent started with conversationId: "11111111-2222-3333-4444-555555555555"',
        locations: [],
      },
      [],
    );
    expect(sub.detail.type).toBe("sub_agent");
    if (sub.detail.type === "sub_agent") {
      expect(sub.detail.childSessionId).toBe("11111111-2222-3333-4444-555555555555");
    }

    const artifact = mapAntigravityToolCall(
      {
        id: "call-4",
        name: "write_file",
        title: "write_file",
        status: "completed",
        input: {
          Path: "/brain/plan.md",
          Content: "# Plan",
          ArtifactMetadata: {
            Summary: "Architecture plan",
            UserFacing: true,
            RequestFeedback: true,
          },
        },
        output: "Created",
        locations: [],
      },
      [],
    );
    expect(artifact.artifactFeedbackRequest).toEqual({
      filePath: "/brain/plan.md",
      summary: "Architecture plan",
    });

    const mcp = mapAntigravityToolCall(
      {
        id: "call-5",
        name: "call_mcp_tool",
        title: "call_mcp_tool",
        status: "completed",
        input: {
          ServerName: "paseo",
          ToolName: "list_workspaces",
          Arguments: {},
        },
        output: "[]",
        locations: [],
      },
      ["paseo"],
    );
    expect(mcp.displayName).toBe("paseo.list_workspaces");
  });

  it("extracts subagent invocations and child conversationIds from real agy transcript.jsonl format", () => {
    const parentId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const childId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const unrelatedId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const jsonl = [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          {
            name: "invoke_subagent",
            args: {
              TypeName: '"research"',
              Role: '"Provider Code Reviewer"',
              Prompt: '"Audit provider.ts"',
            },
          },
        ],
      }),
      // Unrelated step mentioning "conversation" and another UUID must NOT bind
      JSON.stringify({
        type: "USER_INPUT",
        content: `Previous conversation ${unrelatedId}`,
      }),
      JSON.stringify({
        type: "GENERIC",
        status: "DONE",
        content: `Created the following subagent:\n{"conversationId": "${childId}"}`,
      }),
    ].join("\n");

    const parsed = parseSubagentsFromTranscriptJsonl(jsonl, parentId);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual({
      conversationId: childId,
      role: "Provider Code Reviewer",
      typeName: "research",
      promptPreview: "Audit provider.ts",
    });
  });
});
