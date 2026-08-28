/**
 * PiRpcClient — a small, dependency-free client for a `pi --mode rpc` child.
 *
 * RPC mode is a persistent process speaking strict JSONL over stdin/stdout:
 * commands in, responses + events out. Compared with the one-shot `--mode json -p`
 * transport this buys us
 *   - a real control channel (`abort`, `set_auto_retry`, `set_thinking_level`),
 *   - authoritative state queries (`get_state`, `get_session_stats`) instead of
 *     numbers scraped from the event stream,
 *   - multi-turn steering (we can ask an agent that forgot to `submit` to do so),
 *   - graceful shutdown: closing stdin makes the child exit 0 after flushing its
 *     session, where the old transport had to SIGTERM/SIGKILL it.
 *
 * Framing follows docs/rpc.md: split on LF only (never a generic line reader —
 * U+2028/U+2029 are legal inside JSON strings), tolerate a trailing CR.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";

export interface RpcEvent {
  type: string;
  [key: string]: unknown;
}

interface RpcResponse {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

/** A blocking UI request from a child extension, as it arrives on the wire. */
export interface DialogRequest {
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  content?: string;
}

/** What we send back. Shapes follow docs/rpc.md, per method. */
export type DialogResponse =
  | { cancelled: true }
  | { value?: string; confirmed?: boolean };

export interface RpcClientOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** How long a command may wait for its response before rejecting. */
  requestTimeoutMs?: number;
  /**
   * Answers a child extension's blocking dialog request — this is how a
   * subagent reaches the human in front of the orchestrator.
   *
   * Omit it and dialogs are declined immediately, which is the right default
   * for a headless client: a child that asks would otherwise wedge the run.
   */
  onDialog?: (request: DialogRequest) => Promise<DialogResponse>;
}

/** Dialog UI methods a child extension may request. */
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const SIGTERM_GRACE_MS = 3_000;

export class PiRpcClient {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private readonly listeners = new Set<(event: RpcEvent) => void>();
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private exitPromise: Promise<number> = Promise.resolve(0);
  private exited = false;
  private exitCode: number | null = null;
  private stderrChunks: string[] = [];
  /** Dialog ids sent by the child that we have not answered yet. */
  private readonly openDialogs = new Set<string>();
  private readonly requestTimeoutMs: number;

  constructor(private readonly options: RpcClientOptions) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /** Spawns the child. Resolves as soon as the process object exists. */
  start(): void {
    if (this.proc) throw new Error("PiRpcClient already started");

    const proc = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;

    readJsonLines(proc.stdout, (line) => this.handleLine(line));
    const errDecoder = new StringDecoder("utf8");
    proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrChunks.push(errDecoder.write(chunk));
      // Keep the tail only — a chatty child must not grow the parent unboundedly.
      if (this.stderrChunks.length > 200) this.stderrChunks.splice(0, this.stderrChunks.length - 200);
    });

    // A broken pipe after the child exits is expected; never let it crash the parent.
    proc.stdin.on("error", () => {});

    this.exitPromise = new Promise<number>((resolve) => {
      const finish = (code: number | null) => {
        if (this.exited) return;
        this.exited = true;
        this.exitCode = code;
        this.failPending(new Error(`pi child exited (code ${code ?? "unknown"})`));
        resolve(code ?? 1);
      };
      proc.on("close", finish);
      proc.on("error", (err) => {
        this.stderrChunks.push(`spawn error: ${err.message}\n`);
        finish(1);
      });
    });
  }

  /** Subscribe to events (and responses that carry no pending request). */
  on(listener: (event: RpcEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get stderr(): string {
    return this.stderrChunks.join("");
  }

  get running(): boolean {
    return !!this.proc && !this.exited;
  }

  /** Resolves with the child's exit code. */
  waitForExit(): Promise<number> {
    return this.exitPromise;
  }

  /** Sends a command without waiting for its response. */
  notify(command: Record<string, unknown>): void {
    this.write({ ...command });
  }

  /** Sends a command and resolves with its `data` payload, or rejects on failure. */
  request<T = unknown>(command: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (!this.running) return Promise.reject(new Error("pi child is not running"));
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC command "${String(command.type)}" timed out`));
      }, timeoutMs ?? this.requestTimeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.write({ ...command, id });
    });
  }

  /** Like `request`, but resolves to `undefined` instead of throwing. */
  async tryRequest<T = unknown>(command: Record<string, unknown>, timeoutMs?: number): Promise<T | undefined> {
    try {
      return await this.request<T>(command, timeoutMs);
    } catch {
      return undefined;
    }
  }

  /**
   * Graceful shutdown: abort any in-flight run, close stdin (the child then
   * flushes its session and exits 0), and escalate to signals only if it hangs.
   */
  async shutdown(opts: { abort?: boolean; graceMs?: number } = {}): Promise<number> {
    const proc = this.proc;
    if (!proc) return 0;
    if (this.exited) return this.exitCode ?? 0;

    // A child blocked on a question ignores `abort` and never reaches the
    // stdin close, so release it before asking it to stop.
    this.cancelOpenDialogs();
    if (opts.abort) this.notify({ type: "abort" });
    try {
      proc.stdin.end();
    } catch {
      /* already closed */
    }

    const graceMs = opts.graceMs ?? SIGTERM_GRACE_MS;
    const exited = await raceWithTimeout(this.exitPromise, graceMs);
    if (exited !== undefined) return exited;

    proc.kill("SIGTERM");
    const afterTerm = await raceWithTimeout(this.exitPromise, SIGTERM_GRACE_MS);
    if (afterTerm !== undefined) return afterTerm;

    proc.kill("SIGKILL");
    return this.exitPromise;
  }

  // ── internals ────────────────────────────────────────────────────

  private write(payload: Record<string, unknown>): void {
    if (!this.proc || this.exited) return;
    try {
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      /* child gone — pending requests time out or reject on exit */
    }
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // non-JSON noise on stdout
    }
    if (!parsed || typeof parsed !== "object") return;
    const message = parsed as RpcEvent;

    if (message.type === "response") {
      const response = message as unknown as RpcResponse;
      const entry = response.id ? this.pending.get(response.id) : undefined;
      if (entry && response.id) {
        this.pending.delete(response.id);
        clearTimeout(entry.timer);
        if (response.success) entry.resolve(response.data);
        else entry.reject(new Error(response.error || `RPC command "${response.command}" failed`));
        return;
      }
    }

    // Blocking dialog from a child extension. The child is stopped dead until
    // we answer, so answer exactly once, whatever happens, and do not fan the
    // request out to listeners — it is a request to us, not an event.
    if (message.type === "extension_ui_request" && DIALOG_METHODS.has(String(message.method))) {
      this.handleDialog(message as unknown as DialogRequest);
      return;
    }

    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch {
        /* a broken listener must not break the stream */
      }
    }
  }

  /**
   * Route one dialog to the handler and answer it.
   *
   * The id is remembered until it is answered so `shutdown()` can release a
   * child that is still blocked on a question nobody is going to answer.
   */
  private handleDialog(request: DialogRequest): void {
    const handler = this.options.onDialog;
    if (!handler) {
      this.write({ type: "extension_ui_response", id: request.id, cancelled: true });
      return;
    }

    this.openDialogs.add(request.id);
    void handler(request)
      .then((response) => this.answerDialog(request.id, response))
      .catch(() => this.answerDialog(request.id, { cancelled: true }));
  }

  private answerDialog(id: string, response: DialogResponse): void {
    if (!this.openDialogs.delete(id)) return; // already answered (shutdown raced us)
    this.write({ type: "extension_ui_response", id, ...response });
  }

  /** Unblocks a child still waiting on a dialog, so it can flush and exit. */
  private cancelOpenDialogs(): void {
    for (const id of [...this.openDialogs]) this.answerDialog(id, { cancelled: true });
  }

  private failPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}

/**
 * Strict JSONL reader: records are delimited by LF only, with an optional
 * trailing CR stripped. Exported for tests.
 */
export function readJsonLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const consume = (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      let line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      onLine(line);
      index = buffer.indexOf("\n");
    }
  };

  stream.on("data", (chunk: Buffer | string) => {
    consume(typeof chunk === "string" ? chunk : decoder.write(chunk));
  });
  stream.on("end", () => {
    consume(decoder.end());
    if (buffer.length > 0) {
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      buffer = "";
      onLine(line);
    }
  });
}

async function raceWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
