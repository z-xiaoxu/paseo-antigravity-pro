# Antigravity Pro

Antigravity Pro connects Paseo directly to the official Antigravity CLI (`agy`) so sessions expose per-turn conversation and file rewind, live turn steering, structured tool cards, local artifact and subagent panels, context window metrics, and throttled quota reporting.

## How it works

The plugin registers the `Antigravity Pro` provider (`antigravity-pro`) directly over the official `agy acp` JSON-RPC stdio server rather than routing through a generic ACP wrapper. It preserves Antigravity session metadata, step-level fork identifiers, live steering during active turns, pre-edit file snapshots for file rollback, per-turn token usage, and 1M context window usage.

For quota reporting, the plugin runs the official read-only `agy -p /usage --output-format json` command only while Paseo is actively requesting usage reports or after completed turns once the configured cooldown elapses. Requests are deduplicated with a single-flight lock, jittered cooldown windows, failure backoff, and disk-persisted caching.

## Setup

Requires Paseo 0.18.1 or later on macOS, Linux, or Windows, and an installed and signed-in Antigravity CLI (`agy`) 1.5.1 or later (1.5.28 or later is recommended for per-turn conversation forking).

Configure optional settings under Settings > Plugins > Antigravity Pro, including a custom `agy` binary path, default sandbox mode, eager MCP schema loading, and quota cooldown intervals.

If you previously enabled another Antigravity quota plugin, disable it so Paseo does not run duplicate quota checks.

## Capabilities, data access, and limits

- Conversation, file, and combined per-turn rewind using `session/fork` (`_meta.jetbrains.air.fork`) together with local pre-edit file snapshots.
- Live turn steering (`prompt.steer`) while a turn is running, plus composer toggles for `--sandbox` and eager MCP schema loading.
- Structured timeline mapping for file diffs (`edit_file` and `write_file`), step checklists (`update_steps`), subagent calls (`invoke_subagent`), interactive question cards (`ask_question`), and plan feedback metadata.
- Per-turn input/output token footers, context window utilization metrics, and subscription tier display.
- Agent panels (`AGY Artifacts` with review feedback and `Approve & Proceed` actions, and `AGY Subagents`) plus a `/artifact` slash command, backed by read-only inspection of `~/.gemini/antigravity-cli/brain/` for both `antigravity-pro` and built-in `antigravity` sessions.
- Data access and network destinations: prompts, attached images, workspace context, and tool results are sent to Google Antigravity through the local `agy acp` process under your signed-in `agy` account. Quota checks execute `agy -p /usage --output-format json` via the same CLI. The plugin never reads OAuth token files directly and never calls undocumented Google endpoints.
- Local disk storage: reads `~/.paseo/config.json` to inherit configured `agy` command paths or environment variables, reads `~/.gemini/antigravity-cli/brain/` in read-only mode for artifact and subagent panels, and writes only throttled usage cache files (`0600`) under the Paseo plugin data directory (`~/.paseo/plugin-data/paseo-antigravity-pro/`). Pre-edit workspace file snapshots for file rewind are kept in memory for the active session and scoped strictly inside the session workspace.
- Updates: the provider's manual Update action runs `agy update` only when explicitly triggered by the user in Paseo; the plugin never downloads or updates `agy` automatically during activation or health checks.
