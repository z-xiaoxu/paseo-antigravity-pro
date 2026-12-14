# Antigravity Pro — Native Deep Antigravity Provider for Paseo

`Antigravity Pro` (plugin ID: `paseo-antigravity-pro`, provider ID: `antigravity-pro`) is a zero-runtime-dependency [Paseo](https://paseo.sh) plugin that connects directly to the official Antigravity CLI (`agy acp` and `agy -p /usage`) for first-class provider parity, local Artifacts/Subagents panels, and safe throttled quota reporting.

---

## Features

- **Direct `agy acp` JSON-RPC Provider (`antigravity-pro`)**:
  - **3-Scope Per-Turn Rewind**: Roll back conversation only (`session/fork` with `_meta.jetbrains.air.fork`), files only (pre-edit file snapshots), or both together without touching Git staging state.
  - **Live Turn Steering (`prompt.steer`)**: Send follow-up guidance while a turn is actively running.
  - **Elicitation & Plan Approval**: Maps `ask_question` elicitation forms and `ArtifactMetadata.RequestFeedback` plans into Paseo interactive cards, and surfaces `_meta.antigravity.autoReview` escalation reasons.
  - **Structured Tool Mapping**: Native diff cards for `edit_file` / `write_file`, Todo checklists for `update_steps`, and subagent cards for `invoke_subagent`.
  - **Context & Token Telemetry**: Per-turn input/output token footers, 1M context window utilization metrics, and subscription tier display.
  - **Composer Controls**: Per-session `--sandbox` and eager MCP schema loading toggles, plus on-demand `agy update` support.
- **Cross-Platform Agent Panels** (compatible with both `antigravity-pro` and built-in `antigravity` sessions):
  - **`AGY Artifacts`**: Read-only viewer for `~/.gemini/antigravity-cli/brain/<sessionId>/` Markdown artifacts with inline feedback quotes and one-click **Approve & Proceed** (also accessible via `/artifact` or Command Center).
  - **`AGY Subagents`**: Live status and transcript summary view for spawned subagents and swarm workers.
- **Account-Safe Dynamic Quota Reporting**:
  - Uses only the official read-only `agy -p /usage --output-format json` command.
  - Never reads OAuth token files directly, never calls undocumented Google endpoints, and never runs 24/7 idle background timers.
  - Refreshes dynamically during active Paseo usage and after completed turns, guarded by jittered cooldown windows, single-flight deduplication, failure backoff, and `0600` disk-persisted caching.

---

## Requirements

- **Paseo**: `>= 0.18.1` (daemon and app)
- **Antigravity CLI (`agy`)**: `>= 1.5.1` installed and signed in on the Paseo host (`>= 1.5.28` recommended for per-turn `session/fork`)
- **OS**: macOS / Linux / Windows
- **Node.js**: `>= 20` (for local development/tests only; managed Git/npm installs compile directly in Paseo with zero runtime npm dependencies)

---

## Installation

Make sure plugins are enabled in Paseo (`Settings > Plugins > Enable plugins`, or `"pluginsEnabled": true` in `~/.paseo/config.json` followed by `paseo reload`).

### Install from GitHub

```bash
paseo plugin install github:z-xiaoxu/paseo-antigravity-pro --ref main
```

Update later with:

```bash
paseo plugin update paseo-antigravity-pro
```

### Local Development

```bash
git clone https://github.com/z-xiaoxu/paseo-antigravity-pro.git
cd paseo-antigravity-pro
npm install
npm run verify
paseo plugin install "$(pwd)"
paseo plugin ls
```

Reload after edits:

```bash
npm run verify && paseo plugin reload paseo-antigravity-pro
```

> **Note on duplicate quota sources**: If you previously installed a separate Antigravity quota plugin, disable it (`paseo plugin disable <id>`) so Paseo only queries `agy -p /usage` once.

---

## Data & Privacy

- Conversation prompts, images, workspace context, and tool results are transmitted through your local `agy acp` binary to Google Antigravity using your existing `agy` login.
- `AGY Artifacts` and `AGY Subagents` read `~/.gemini/antigravity-cli/brain/` strictly locally with zero external network calls.
- Quota cache (`usage-cache.json`, `0600`) and per-turn file snapshots are stored locally under `~/.paseo/plugin-data/paseo-antigravity-pro/`.

---

## License

[MIT](./LICENSE)
