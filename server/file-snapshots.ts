import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export type FileBeforeState =
  | { existed: true; content: Buffer }
  | { existed: false };

const MAX_SNAPSHOT_BYTES_PER_FILE = 4 * 1024 * 1024;
const MAX_TRACKED_TURNS = 40;

/**
 * Tracks pre-edit file contents keyed by 1-based user turn index so `session.revert`
 * with `scope: "files" | "both"` can cleanly roll back disk edits made during or after
 * the target user turn without polluting the workspace's Git index or stash.
 */
export class TurnFileSnapshotStore {
  private readonly snapshotsByTurn = new Map<number, Map<string, FileBeforeState>>();

  async captureBeforeWrite(turnIndex: number, rawPath: string, cwd: string): Promise<void> {
    if (turnIndex <= 0 || !rawPath.trim()) return;
    const resolved = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(cwd, rawPath);

    let turnMap = this.snapshotsByTurn.get(turnIndex);
    if (!turnMap) {
      turnMap = new Map();
      this.snapshotsByTurn.set(turnIndex, turnMap);
      this.pruneOldestTurns();
    }
    if (turnMap.has(resolved)) {
      return;
    }

    try {
      const info = await stat(resolved);
      if (!info.isFile()) return;
      if (info.size > MAX_SNAPSHOT_BYTES_PER_FILE) return;
      const content = await readFile(resolved);
      turnMap.set(resolved, { existed: true, content });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        turnMap.set(resolved, { existed: false });
      }
    }
  }

  /**
   * Restores every file touched in turns >= `fromTurnIndex` back to its state immediately
   * before its earliest modification in `[fromTurnIndex, +inf)`.
   */
  async restoreFromTurn(fromTurnIndex: number): Promise<string[]> {
    const earliestState = new Map<string, FileBeforeState>();
    const matchingTurns = [...this.snapshotsByTurn.keys()]
      .filter((turn) => turn >= fromTurnIndex)
      .sort((a, b) => a - b);

    for (const turn of matchingTurns) {
      const turnMap = this.snapshotsByTurn.get(turn);
      if (!turnMap) continue;
      for (const [filePath, state] of turnMap.entries()) {
        if (!earliestState.has(filePath)) {
          earliestState.set(filePath, state);
        }
      }
    }

    const restoredPaths: string[] = [];
    for (const [filePath, state] of earliestState.entries()) {
      if (state.existed) {
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, state.content);
      } else {
        await rm(filePath, { force: true });
      }
      restoredPaths.push(filePath);
    }

    for (const turn of matchingTurns) {
      this.snapshotsByTurn.delete(turn);
    }
    return restoredPaths;
  }

  clear(): void {
    this.snapshotsByTurn.clear();
  }

  private pruneOldestTurns(): void {
    if (this.snapshotsByTurn.size <= MAX_TRACKED_TURNS) return;
    const sorted = [...this.snapshotsByTurn.keys()].sort((a, b) => a - b);
    while (this.snapshotsByTurn.size > MAX_TRACKED_TURNS && sorted.length > 0) {
      const oldest = sorted.shift();
      if (oldest !== undefined) this.snapshotsByTurn.delete(oldest);
    }
  }
}
