/**
 * The subagent runner: drives one child `pi --mode rpc` process from spawn to
 * result.
 *
 * Lifecycle
 *   1. spawn the child and hand it its instructions (flags) — never the task
 *   2. handshake: `get_state` for the real model + context window, enable pi's
 *      own transient-error retry (so this extension needs no retry loop)
 *   3. `prompt` with the assembled task, then follow the event stream until the
 *      run settles
 *   4. if the agent stopped without calling `submit`, nudge it (budgeted)
 *   5. `get_session_stats` for authoritative usage, then shut down gracefully
 *
 * Stopping is cooperative throughout: `abort` + closing stdin lets the child
 * flush its session and exit 0; signals are only an escalation path.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { ASK_TOOL_NAME, type SubagentConfig } from "../agents/config";
import { SUBMIT_NUDGE, buildIsolatedAppendPrompt } from "../agents/prompt";
import { ASK_TUNNEL_ENV } from "./ask-protocol";
import { throttle } from "../util/throttle";
import { buildForkArgs, buildIsolatedArgs, resolvePiBinary, type PiBinary } from "./args";
import { writeFeedbackRecords } from "./feedback-store";
import { PiRpcClient, type DialogRequest, type DialogResponse, type RpcEvent } from "./rpc-client";
import { applyEvent, applySessionStats, createRunState, type RunState, type SessionStats } from "./run-state";
import { NULL_OBSERVER, type RunObserver, type SubagentResult } from "./types";

const UPDATE_THROTTLE_MS = 150;
const HANDSHAKE_TIMEOUT_MS = 20_000;
const IDLE_CHECK_INTERVAL_MS = 15_000;
/** How often the wall-clock limit re-checks while a question is open. */
const DIALOG_RECHECK_MS = 5_000;
/** How long after `agent_end` we wait for `agent_settled` before settling ourselves. */
const SETTLE_GRACE_MS = 1_500;
/** Errors caused by our own post-submit abort, which are not run failures. */
const ABORT_NOISE = /abort/i;

/** Path to the lean child extension providing submit/feedback to isolated children. */
const CHILD_EXTENSION_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "subagent-child.ts");

/** Set when the subagent forks the parent conversation instead of running isolated. */
export interface ForkContext {
  /** Session file (or serialized branch) to fork from. */
  source: string;
  /** True when the parent had no session file → the child stays ephemeral. */
  ephemeral: boolean;
  /** Allowed tool names; empty = unrestricted (no runtime guard). */
  allowedTools: string[];
  /** Leading user message: agent instructions + constraints + task. */
  userMessage: string;
}

export interface RunRequest {
  config: SubagentConfig;
  /** Assembled task text. */
  task: string;
  /** Resolved model (`provider/id`), or undefined to let the child decide. */
  model?: string;
  /** Effective thinking level for this run; "" = inherit the parent's. */
  thinking?: string;
  /** The parent's own `--append-system-prompt`, forwarded to isolated children. */
  parentAppend: string;
  fork?: ForkContext;
  cwd: string;
  signal?: AbortSignal;
  /** Built once the live state exists, e.g. to attach a TUI widget to it. */
  createObserver?: (state: RunState) => RunObserver;
  /**
   * Answers a blocking question the child puts to the orchestrator. Omit it and
   * the child is told nobody is there, which is what a headless run wants.
   */
  onDialog?: (request: DialogRequest) => Promise<DialogResponse>;
  /** Override the `pi` entry point to spawn (tests inject a stand-in child). */
  piBinary?: PiBinary;
  /** Where the child writes its session; omit to run it ephemerally. */
  sessionDir?: string;
  startTime?: number;
}

export interface RunHandle {
  /** Live state — safe to read from a renderer while the run is in flight. */
  readonly state: RunState;
  readonly result: Promise<SubagentResult>;
  /** Cooperative stop; the run resolves with `aborted: true`. */
  stop(reason?: string): void;
}

type SettleReason = "settled" | "submitted" | "aborted" | "timeout" | "idle" | "exited";

/**
 * Whether the idle watchdog should call the run stuck.
 *
 * A child blocked on a question the user has not answered is silent on purpose,
 * so an outstanding question freezes the clock entirely: reading a question for
 * longer than the idle timeout must not kill the run it belongs to.
 */
export function shouldIdleOut(opts: {
  idleMs: number;
  idleTimeoutMs: number;
  pendingDialogs: number;
}): boolean {
  if (opts.pendingDialogs > 0) return false;
  return opts.idleMs > opts.idleTimeoutMs;
}

/**
 * How long the wall-clock watchdog should wait before looking again, or 0 when
 * the limit has been reached.
 *
 * The limit bounds how long the AGENT may work, so time the human spent
 * answering its questions is subtracted, and while a question is still open the
 * watchdog only re-checks — it never fires.
 */
export function remainingWallClock(opts: {
  timeoutMs: number;
  elapsedMs: number;
  dialogWaitMs: number;
  pendingDialogs: number;
  recheckMs: number;
}): number {
  if (opts.pendingDialogs > 0) return opts.recheckMs;
  return Math.max(0, opts.timeoutMs - (opts.elapsedMs - opts.dialogWaitMs));
}

/** Starts a subagent run. The handle exposes live state plus the eventual result. */
export function startSubagentRun(request: RunRequest): RunHandle {
  const { config } = request;
  const state = createRunState();
  const observer = request.createObserver?.(state) ?? NULL_OBSERVER;
  const startTime = request.startTime ?? Date.now();

  let stopReason: string | undefined;
  let aborted = false;
  let submitAbortSent = false;
  let lastActivity = Date.now();
  /** Total time spent waiting on the human, excluded from the wall-clock limit. */
  let dialogWaitMs = 0;

  const notify = throttle(() => {
    state.progress.durationMs = Date.now() - startTime;
    observer.update();
  }, UPDATE_THROTTLE_MS);

  let client: PiRpcClient | undefined;
  let settle: ((reason: SettleReason) => void) | undefined;
  // A run can finish before anyone is waiting on it (a fast child, a slow
  // await). Remember that, so the next wait resolves instead of hanging.
  let missedSettle: SettleReason | undefined;
  let settleGraceTimer: ReturnType<typeof setTimeout> | undefined;

  const clearGrace = () => {
    if (settleGraceTimer) {
      clearTimeout(settleGraceTimer);
      settleGraceTimer = undefined;
    }
  };

  const signalSettle = (reason: SettleReason) => {
    if (settle) settle(reason);
    else missedSettle = reason;
  };

  const abortRun = (reason: string) => {
    if (aborted) return;
    aborted = true;
    stopReason = reason;
    state.progress.lastMessage = reason;
    void client?.shutdown({ abort: true });
    signalSettle("aborted");
  };

  /**
   * A child blocked on a question is silent by design. Count those questions so
   * the watchdogs can tell "waiting on a human" from "wedged", and so the
   * widget can say which it is.
   */
  const handleDialog = async (dialog: DialogRequest): Promise<DialogResponse> => {
    const handler = request.onDialog;
    if (!handler) return { cancelled: true };
    state.progress.pendingDialogs++;
    const askedAt = Date.now();
    notify();
    try {
      return await handler(dialog);
    } finally {
      dialogWaitMs += Date.now() - askedAt;
      state.progress.pendingDialogs = Math.max(0, state.progress.pendingDialogs - 1);
      // The child resumes on the answer, so the silence starts counting now,
      // not from whenever the question was asked.
      lastActivity = Date.now();
      notify();
    }
  };

  const onExternalAbort = () => abortRun("Stopped by the user.");
  if (request.signal) {
    if (request.signal.aborted) aborted = true;
    else request.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const handleEvent = (event: RpcEvent) => {
    lastActivity = Date.now();
    clearGrace();
    applyEvent(state, event);

    if (state.submitted) {
      // The deliverable is in hand — stop the child's turn right away rather than
      // pay for another LLM call it would only waste.
      if (!submitAbortSent) {
        submitAbortSent = true;
        client?.notify({ type: "abort" });
      }
      signalSettle("submitted");
    } else if (event.type === "agent_settled") {
      signalSettle("settled");
    } else if (event.type === "agent_end" && event.willRetry !== true) {
      // pi <0.84 has no `agent_settled`; settle on a quiet stream after agent_end.
      settleGraceTimer = setTimeout(() => signalSettle("settled"), SETTLE_GRACE_MS);
    }

    notify();
  };

  /** Resolves when the current prompt has run its course (or the run ended). */
  const waitForSettle = (): Promise<SettleReason> =>
    new Promise<SettleReason>((resolve) => {
      let idleTimer: ReturnType<typeof setInterval> | undefined;
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      let done = false;

      const finish = (reason: SettleReason) => {
        if (done) return;
        done = true;
        settle = undefined;
        if (idleTimer) clearInterval(idleTimer);
        if (hardTimer) clearTimeout(hardTimer);
        clearGrace();
        resolve(reason);
      };
      settle = finish;

      if (aborted) {
        finish("aborted");
        return;
      }
      if (missedSettle) {
        const reason = missedSettle;
        missedSettle = undefined;
        finish(reason);
        return;
      }

      lastActivity = Date.now();
      idleTimer = setInterval(() => {
        const idleMs = Date.now() - lastActivity;
        const pendingDialogs = state.progress.pendingDialogs;
        if (!shouldIdleOut({ idleMs, idleTimeoutMs: config.idleTimeoutMs, pendingDialogs })) return;
        state.progress.error = `No activity for ${Math.round(idleMs / 1000)}s — the subagent appears stuck.`;
        abortRun("Stopped: the subagent went silent.");
        finish("idle");
      }, IDLE_CHECK_INTERVAL_MS);
      idleTimer.unref?.();

      if (config.timeoutMs > 0) {
        const armHardTimer = () => {
          const remaining = remainingWallClock({
            timeoutMs: config.timeoutMs,
            elapsedMs: Date.now() - startTime,
            dialogWaitMs,
            pendingDialogs: state.progress.pendingDialogs,
            recheckMs: DIALOG_RECHECK_MS,
          });
          if (remaining > 0) {
            hardTimer = setTimeout(armHardTimer, remaining);
            hardTimer.unref?.();
            return;
          }
          state.progress.error = `Exceeded the ${Math.round(config.timeoutMs / 1000)}s time limit.`;
          abortRun("Stopped: time limit reached.");
          finish("timeout");
        };
        armHardTimer();
      }

      // A dead child settles the wait too — otherwise a crash would hang here.
      void client?.waitForExit().then(() => finish("exited"));
    });

  const result = (async (): Promise<SubagentResult> => {
    let tempDir: string | undefined;
    let childExit = 0;
    let nudges = 0;
    let sessionFile: string | undefined;
    let sessionId: string | undefined;

    try {
      // Already stopped before we spawned anything — don't pay for a child.
      if (aborted) throw new AbortedError();

      tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `pi-subagent-${config.name}-`));

      const piBinary = request.piBinary ?? resolvePiBinary();
      const { args, env, message } = await prepareLaunch(request, tempDir);

      client = new PiRpcClient({
        command: piBinary.command,
        args: [...piBinary.baseArgs, ...args],
        cwd: request.cwd,
        env,
        onDialog: request.onDialog ? handleDialog : undefined,
      });
      client.on(handleEvent);
      client.start();
      state.progress.status = "running";
      notify();

      if (aborted) throw new AbortedError();

      // ── Handshake ──────────────────────────────────────────────
      const childState = await client.tryRequest<{
        model?: { id?: string; provider?: string; contextWindow?: number } | null;
        sessionFile?: string;
        sessionId?: string;
      }>({ type: "get_state" }, HANDSHAKE_TIMEOUT_MS);

      // Where the child's own transcript lives, straight from the child rather
      // than guessed from the directory: a run is only traceable if the path in
      // its report is the file it actually wrote.
      if (childState?.sessionFile) sessionFile = childState.sessionFile;
      if (childState?.sessionId) sessionId = childState.sessionId;

      if (childState?.model) {
        const { provider, id, contextWindow } = childState.model;
        if (!state.model && id) state.model = provider ? `${provider}/${id}` : id;
        if (contextWindow) state.usage.contextWindow = contextWindow;
      } else if (!client.running) {
        // The child died before it could answer — surface why, not a timeout.
        childExit = await client.waitForExit();
        throw new Error(firstErrorLine(client.stderr) || `pi child exited with code ${childExit}`);
      }

      // pi retries transient provider errors (429/5xx/overloaded) itself; the
      // retry shows up as auto_retry_* events instead of a respawn from here.
      await client.tryRequest({ type: "set_auto_retry", enabled: true }, HANDSHAKE_TIMEOUT_MS);

      // ── Run ────────────────────────────────────────────────────
      await sendPrompt(client, message);
      let reason = await waitForSettle();

      // ── Nudge: a run without `submit` has no authoritative result ──
      while (
        reason === "settled" &&
        !state.submitted &&
        !aborted &&
        nudges < config.submitNudges &&
        client.running
      ) {
        nudges++;
        missedSettle = undefined;
        state.progress.lastMessage = "Asking the subagent to submit its result…";
        notify();
        await sendPrompt(client, SUBMIT_NUDGE);
        reason = await waitForSettle();
      }

      // ── Authoritative usage, then a clean stop ─────────────────
      if (client.running && !aborted) {
        const stats = await client.tryRequest<SessionStats>({ type: "get_session_stats" }, HANDSHAKE_TIMEOUT_MS);
        applySessionStats(state, stats);
      }
      childExit = await client.shutdown({ abort: true });
    } catch (err) {
      if (!(err instanceof AbortedError)) {
        const messageText = err instanceof Error ? err.message : String(err);
        state.errorMessage ??= messageText;
        state.progress.error ??= messageText;
      }
      if (client) childExit = await client.shutdown({ abort: true });
    } finally {
      notify.cancel();
      if (request.signal) request.signal.removeEventListener("abort", onExternalAbort);
      if (tempDir) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      }
    }

    // ── Assemble the result ──────────────────────────────────────
    const { progress } = state;
    progress.durationMs = Date.now() - startTime;

    if (state.submitted) {
      // We stop the child mid-turn on purpose once it submits, so the abort it
      // reports back is expected bookkeeping, not a failed run.
      if (state.errorMessage && ABORT_NOISE.test(state.errorMessage)) state.errorMessage = undefined;
      if (progress.error && ABORT_NOISE.test(progress.error)) progress.error = undefined;
      if (state.stopReason === "aborted") state.stopReason = undefined;
    }

    const failed = aborted || (!state.submitted && (!!state.errorMessage || childExit !== 0));
    progress.status = failed ? "failed" : "completed";
    if (aborted && stopReason) progress.lastMessage = stopReason;

    const stderr = [cleanStderr(client?.stderr ?? ""), ...state.diagnostics].filter(Boolean).join("\n").trim();

    const result: SubagentResult = {
      task: request.task,
      exitCode: failed ? childExit || 1 : 0,
      messages: state.messages,
      stderr,
      usage: state.usage,
      model: state.model,
      stopReason: state.stopReason,
      errorMessage: state.errorMessage,
      progress,
      submittedText: state.submittedText,
      feedbacks: state.feedbacks,
      nudges,
      aborted,
      ...(sessionFile ? { sessionFile } : {}),
      ...(sessionId ? { sessionId } : {}),
    };

    if (state.feedbacks.length > 0) {
      result.feedbackDir = writeFeedbackRecords({
        role: config.name,
        model: state.model,
        task: request.task,
        cwd: request.cwd,
        exitCode: result.exitCode,
        usage: state.usage,
        messages: state.messages,
        feedbacks: state.feedbacks,
        durationMs: progress.durationMs,
      });
    }

    observer.update();
    observer.dispose();
    return result;
  })();

  return {
    state,
    result,
    stop(reason?: string) {
      abortRun(reason ?? "Stopped by the user.");
    },
  };
}

// ── Launch preparation ─────────────────────────────────────────────────

class AbortedError extends Error {}

interface Launch {
  args: string[];
  env: NodeJS.ProcessEnv;
  /** The message sent as the child's first `prompt` command. */
  message: string;
}

async function prepareLaunch(request: RunRequest, tempDir: string): Promise<Launch> {
  const { config, fork } = request;

  if (fork) {
    return {
      args: buildForkArgs({
        source: fork.source,
        ephemeral: fork.ephemeral,
        model: request.model,
        thinking: request.thinking,
      }),
      env: {
        ...process.env,
        PI_SUBAGENT_ROLE: config.name,
        // Presence of this variable arms the child's in-process tool guard.
        // Omitted when unrestricted, so the child keeps its full toolset.
        ...(fork.allowedTools.length > 0
          ? { PI_SUBAGENT_ALLOWED_TOOLS: fork.allowedTools.join(",") }
          : {}),
      },
      message: fork.userMessage,
    };
  }

  const write = async (name: string, content: string): Promise<string> => {
    const file = path.join(tempDir, name);
    await fs.promises.writeFile(file, content, { encoding: "utf-8", mode: 0o600 });
    return file;
  };

  // Empty when the agent appends nothing and forwards nothing: pass no flag at
  // all rather than point pi at an empty file.
  const append = buildIsolatedAppendPrompt(config, request.parentAppend);
  const appendPromptPath = append.trim() ? await write("append.md", append) : undefined;
  // The identity is applied by the child extension in `before_agent_start`, not
  // via --system-prompt, so pi still builds its tool roster and guidelines.
  const identityPath = config.identity.trim() ? await write("identity.md", config.identity.trim()) : undefined;

  return {
    args: buildIsolatedArgs({
      config,
      appendPromptPath,
      model: request.model,
      thinking: request.thinking,
      childExtensionPath: CHILD_EXTENSION_PATH,
      sessionDir: request.sessionDir,
    }),
    env: {
      ...process.env,
      PI_SUBAGENT_ROLE: config.name,
      ...(identityPath ? { PI_SUBAGENT_IDENTITY_FILE: identityPath } : {}),
      ...(config.piDocs ? { PI_SUBAGENT_PI_DOCS: "1" } : {}),
      // Tells the child's `ask` tool to send questions up to us instead of
      // trying to render them, which it has no terminal to do.
      ...(config.tools.includes(ASK_TOOL_NAME) ? { [ASK_TUNNEL_ENV]: "1" } : {}),
    },
    message: `Task: ${request.task}`,
  };
}

/**
 * Sends a prompt and waits for the child to accept it, so a rejected prompt
 * surfaces as an error instead of silence. If the child is still streaming (it
 * rejects a bare prompt then), the message is queued as a follow-up instead.
 */
async function sendPrompt(client: PiRpcClient, message: string): Promise<void> {
  try {
    await client.request({ type: "prompt", message }, HANDSHAKE_TIMEOUT_MS);
  } catch {
    client.notify({ type: "prompt", message, streamingBehavior: "followUp" });
  }
}

function cleanStderr(stderr: string): string {
  return stderr
    .split("\n")
    .filter((line) => !line.includes("[dashboard]"))
    .join("\n")
    .trim();
}

function firstErrorLine(stderr: string): string {
  return cleanStderr(stderr).split("\n").filter(Boolean).slice(-1)[0] ?? "";
}
