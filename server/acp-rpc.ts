import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export class JsonRpcRemoteError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(err: JsonRpcErrorObject) {
    super(err.message);
    this.name = "JsonRpcRemoteError";
    this.code = err.code;
    this.data = err.data;
  }
}

export interface AcpRpcClientHandlers {
  onNotification(method: string, params: unknown): void | Promise<void>;
  onRequest(method: string, params: unknown): Promise<unknown>;
  onClose(error?: Error): void;
}

interface PendingRpcCall {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Lightweight NDJSON JSON-RPC 2.0 transport over `agy acp` stdio.
 * Preserves all vendor `_meta` fields (`_meta.antigravity.*`, `_meta.jetbrains.air.fork`)
 * without any schema stripping.
 */
export class AgyAcpRpcProcess {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, PendingRpcCall>();
  private readonly handlers: AcpRpcClientHandlers;
  private nextId = 1;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private stderrTail = "";
  private notificationChain: Promise<void> = Promise.resolve();

  private constructor(child: ChildProcess, handlers: AcpRpcClientHandlers) {
    this.child = child;
    this.handlers = handlers;
    this.bindStreams();
  }

  static spawn(options: {
    command: string;
    args: string[];
    cwd?: string;
    env: Record<string, string>;
    handlers: AcpRpcClientHandlers;
  }): AgyAcpRpcProcess {
    const child = spawnProcess(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new AgyAcpRpcProcess(child, options.handlers);
  }

  isUsable(): boolean {
    return !this.closed && this.child.exitCode === null && this.child.signalCode === null;
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (!this.isUsable() || !this.child.stdin) {
      return Promise.reject(new Error(`ACP process is not running (cannot call ${method})`));
    }
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

    return new Promise<T>((resolve, reject) => {
      const entry: PendingRpcCall = {
        method,
        resolve: (val) => resolve(val as T),
        reject,
      };
      if (timeoutMs && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      this.child.stdin!.write(payload, (err) => {
        if (err && this.pending.delete(id)) {
          if (entry.timer) clearTimeout(entry.timer);
          reject(err);
        }
      });
    });
  }

  notify(method: string, params: unknown): void {
    this.writeRaw({ jsonrpc: "2.0", method, params });
  }

  async drainNotifications(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await this.notificationChain;
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.rejectAllPending(new Error("ACP session closed"));

    this.closePromise = (async () => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        return;
      }
      const exited = new Promise<void>((resolve) => {
        this.child.once("close", () => resolve());
      });
      await terminateProcess(this.child, "SIGTERM").catch(() => undefined);
      const graceful = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1200)),
      ]);
      if (!graceful && this.child.exitCode === null) {
        await terminateProcess(this.child, "SIGKILL").catch(() => undefined);
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 800))]);
      }
    })();

    return this.closePromise;
  }

  private bindStreams(): void {
    this.child.stdin?.on("error", () => undefined);

    if (this.child.stderr) {
      this.child.stderr.setEncoding("utf8");
      this.child.stderr.on("data", (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-4096);
      });
    }

    if (this.child.stdout) {
      const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        this.handleIncomingMessage(msg);
      });
    }

    this.child.on("error", (err) => {
      if (this.closed) return;
      this.closed = true;
      this.rejectAllPending(err);
      this.handlers.onClose(err);
    });

    this.child.on("close", (code, signal) => {
      if (this.closed) return;
      this.closed = true;
      const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().split("\n").pop()}` : "";
      const err = new Error(
        `agy acp exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${detail}`,
      );
      this.rejectAllPending(err);
      this.handlers.onClose(err);
    });
  }

  private handleIncomingMessage(msg: Record<string, unknown>): void {
    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const hasMethod = typeof msg.method === "string";

    // 1. Response to one of our requests
    if (hasId && !hasMethod) {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        pending.reject(
          new JsonRpcRemoteError({
            code: typeof errObj.code === "number" ? errObj.code : -32603,
            message: typeof errObj.message === "string" ? errObj.message : "ACP RPC error",
            data: errObj.data,
          }),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Request from `agy acp` to client (e.g. `session/request_permission`)
    if (hasId && hasMethod) {
      const reqId = msg.id;
      const method = msg.method as string;
      void this.handlers
        .onRequest(method, msg.params)
        .then((result) => {
          this.writeRaw({ jsonrpc: "2.0", id: reqId, result });
        })
        .catch((error) => {
          this.writeRaw({
            jsonrpc: "2.0",
            id: reqId,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        });
      return;
    }

    // 3. Server notification (e.g. `session/update`)
    if (!hasId && hasMethod) {
      const method = msg.method as string;
      const next = this.notificationChain.then(() => this.handlers.onNotification(method, msg.params));
      this.notificationChain = next.catch(() => undefined);
    }
  }

  private writeRaw(payload: Record<string, unknown>): void {
    if (!this.isUsable() || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return;
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, () => undefined);
  }

  private rejectAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }
}
