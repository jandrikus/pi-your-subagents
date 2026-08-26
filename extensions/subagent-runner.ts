/**
 * Subagent runner — spawns a pi child process, parses JSON events,
 * tracks progress, renders a live TUI widget, and returns results.
 *
 * Parameterized by SubagentConfig so one runner serves all subagent types.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

import type { SubagentConfig } from "./config";
import {
  buildSubagentArgs,
  buildForkSubagentArgs,
  FEEDBACK_USAGE,
  TASK_INLINE_LIMIT,
} from "./config";
import { writeFeedbackRecords } from "./feedback-tools";
import {
  throttle,
  formatTokens,
  formatDuration,
  formatContextUsage,
  formatUsageStats,
  formatToolPreview,
  extractTextFromContent,
} from "./utils";

// ── Constants ──────────────────────────────────────────────────────────

const UPDATE_THROTTLE_MS = 150;
const ACTIVITY_TIMEOUT_MS = 600_000; // 10 minutes — generous for retries

// ── Rate limit / retry ──────────────────────────────────────────

const MAX_RETRIES = 2; // 3 total attempts
const BASE_BACKOFF_MS = 2000; // start at 2s
const MAX_BACKOFF_MS = 8000; // cap at 8s

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("Aborted during sleep"));
      }, { once: true });
    }
  });
}

function isRateLimitError(stderr: string, errorMessage?: string): boolean {
  const haystack = (stderr + " " + (errorMessage || "")).toLowerCase();
  return /429|too many requests|rate limit|ratelimiterror|quota.*exhausted/i.test(haystack);
}

// ── Types ──────────────────────────────────────────────────────────────

export interface SubagentProgress {
  status: "pending" | "running" | "completed" | "failed";
  recentTools: Array<{ tool: string; args: string; toolCallId?: string; status: "running" | "done" }>;
  toolCount: number;
  tokens: number;
  contextWindow?: number;
  durationMs: number;
  lastMessage: string;
  error?: string;
}

export interface SubagentResult {
  task: string;
  exitCode: number;
  messages: any[];
  stderr: string;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    contextTokens: number;
    contextWindow?: number;
    turns: number;
  };
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  progress: SubagentProgress;
  /** Final result delivered via the `submit` tool, if the agent used it. */
  submittedText?: string;
  /** Texts the agent reported via the `feedback` tool during the run. */
  feedbacks: string[];
  /** Folder where this run's feedback + transcript was persisted, if any. */
  feedbackDir?: string;
}

// Path to the lean child extension that provides feedback/submit to isolated
// children. It sits next to this file in the package.
const CHILD_EXTENSION_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "subagent-child.ts",
);

// ── Pi Binary Resolution ─────────────────────────────────────────────

function resolvePiBinary(): { command: string; baseArgs: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtual = currentScript?.startsWith("/$bunfs/root/");

  // Only use process.argv[1] if it looks like pi itself (not a test runner,
  // vitest worker, tsx wrapper, etc.). Otherwise fall back to the `pi` CLI.
  const isTestRunner =
    currentScript?.includes("vitest") ||
    currentScript?.includes("node_modules") ||
    false;

  if (currentScript && !isBunVirtual && !isTestRunner && fs.existsSync(currentScript)) {
    try {
      const realEntry = fs.realpathSync(currentScript);
      if (/\.(?:mjs|cjs|js)$/i.test(realEntry)) {
        return { command: process.execPath, baseArgs: [realEntry] };
      }
    } catch { /* ignore */ }
  }

  // If the parent process is a generic runtime (node/bun), use the `pi` CLI
  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  if (!isGenericRuntime) {
    return { command: process.execPath, baseArgs: [] };
  }

  return { command: "pi", baseArgs: [] };
}

// ── Fork Options ───────────────────────────────────────────────────────

/**
 * When present, the subagent forks the parent's conversation instead of running
 * isolated. The child reproduces the parent's system prompt (for cache reuse)
 * and the agent's specialization rides in `userMessage`; the restricted toolset
 * is enforced at runtime via the PI_SUBAGENT_ALLOWED_TOOLS env guard.
 */
export interface ForkOptions {
  /** Session file (or serialized branch) to fork from. */
  source: string;
  /** True when the parent had no session file → child stays ephemeral. */
  ephemeral: boolean;
  /** Model to run with — default the parent's, to keep the cache prefix aligned. */
  model?: string;
  /** Thinking level for the run (off/minimal/low/medium/high/xhigh/max); empty = inherit the parent's. */
  thinking?: string;
  /** Allowed tool names. Empty = unrestricted (no guard). */
  allowedTools: string[];
  /** Agent name, surfaced to the child as PI_SUBAGENT_ROLE. */
  role: string;
  /** Leading user message: system prompt + deviations notice + task. */
  userMessage: string;
}

// ── Run Subagent ──────────────────────────────────────────────────────

export async function runSubagent(
  config: SubagentConfig,
  parentAppend: string,
  model: string | undefined,
  thinking: string | undefined,
  task: string,
  signal: AbortSignal | undefined,
  cwd: string,
  startTime: number,
  ui: any,
  fork?: ForkOptions,
): Promise<{ result: SubagentResult; widgetId: string }> {
  const result: SubagentResult = {
    task,
    exitCode: 0,
    messages: [],
    stderr: "",
    feedbacks: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
    progress: {
      status: "running",
      recentTools: [],
      toolCount: 0,
      tokens: 0,
      durationMs: 0,
      lastMessage: "",
    },
  };

  const progress = result.progress;
  const WIDGET_TOOL_LIMIT = 5;
  let lastActivityTime = Date.now();

  // Streaming text state — tracks live text deltas and completed turns
  // for the expanded widget view.
  let streamingText = "";
  const streamingTurns: Array<{ role: string; text: string; tools?: string[] }> = [];
  let currentToolCalls: string[] = [];

  // ── Widget ──
  const widgetId = `subagent-${config.name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let tuiRef: any = null;

  try {
    ui.setWidget(widgetId, (tui: any, theme: any) => {
      tuiRef = tui;
      return {
        render: () => {
          const expanded = ui.getToolsExpanded();
          const duration = formatDuration(Date.now() - startTime);
          const isRunning = progress.status === "running";
          const isFailed = progress.status === "failed";
          const staleMs = Date.now() - lastActivityTime;
          const isStale = isRunning && staleMs > ACTIVITY_TIMEOUT_MS;
          const isWaiting = isRunning && progress.toolCount === 0;
          const icon = isStale ? "⚠" : isWaiting ? "⏳" : isRunning ? "⟳" : isFailed ? "✗" : "✓";
          const iconColor = isStale ? "error" : isWaiting ? "dim" : isRunning ? "warning" : isFailed ? "error" : "success";
          const modelStr = result.model ? theme.fg("dim", ` (${result.model})`) : "";
          const stats = isStale
            ? `${progress.toolCount} tools · ${duration} · probably failed`
            : isWaiting
              ? `${progress.toolCount} tools · ${duration} · waiting for LLM…`
              : `${progress.toolCount} tools · ${duration}`;
          const box = new Box(1, 0, (t: string) => theme.bg("customMessageBg", t));

          box.addChild(new Text(
            `${theme.fg(iconColor, icon)} ${theme.fg("toolTitle", theme.bold(config.name))}${modelStr} — ${theme.fg(isStale ? "error" : "dim", stats)}`,
            0, 0,
          ));

          if (expanded) {
            // ── Expanded view: turns, streaming text, tool log ──

            // Completed turns
            for (const turn of streamingTurns) {
              box.addChild(new Text(theme.fg("accent", "─── Turn ───"), 0, 0));
              if (turn.tools && turn.tools.length > 0) {
                box.addChild(new Text(theme.fg("dim", `  Tools: ${turn.tools.join(", ")}`), 0, 0));
              }
              const turnPreview = turn.text.length > 500
                ? turn.text.slice(0, 500) + "…"
                : turn.text;
              for (const line of turnPreview.split("\n").slice(0, 10)) {
                box.addChild(new Text(`  ${theme.fg("text", line)}`, 0, 0));
              }
              if (turnPreview.split("\n").length > 10) {
                box.addChild(new Text(theme.fg("muted", "  … (truncated)"), 0, 0));
              }
            }

            // Current streaming text
            if (streamingText) {
              box.addChild(new Text(theme.fg("warning", "─── Streaming ───"), 0, 0));
              if (currentToolCalls.length > 0) {
                box.addChild(new Text(theme.fg("dim", `  Tools: ${currentToolCalls.join(", ")}`), 0, 0));
              }
              const streamPreview = streamingText.length > 500
                ? streamingText.slice(-500)
                : streamingText;
              for (const line of streamPreview.split("\n").slice(-10)) {
                box.addChild(new Text(`  ${theme.fg("text", line)}`, 0, 0));
              }
            }

            // Tool log (expanded)
            const tools = progress.recentTools;
            const toShow = tools.slice(-WIDGET_TOOL_LIMIT);
            if (toShow.length > 0) {
              box.addChild(new Text(theme.fg("accent", "─── Tools ───"), 0, 0));
              for (const t of toShow) {
                if (t.status === "running") {
                  box.addChild(new Text(
                    `  ${theme.fg("warning", "▸")} ${theme.fg("muted", t.tool)}: ${theme.fg("dim", t.args)}`,
                    0, 0,
                  ));
                } else {
                  box.addChild(new Text(`    ${theme.fg("muted", t.tool)}: ${theme.fg("dim", t.args)}`, 0, 0));
                }
              }
            }
          } else {
            // ── Collapsed view: compact tool log ──

            const tools = progress.recentTools;
            const toShow = tools.slice(-WIDGET_TOOL_LIMIT);
            const skipped = tools.length - toShow.length;
            if (skipped > 0) {
              box.addChild(new Text(theme.fg("muted", `  … ${skipped} earlier`), 0, 0));
            }
            for (const t of toShow) {
              if (t.status === "running") {
                box.addChild(new Text(
                  `${theme.fg("warning", "▸")} ${theme.fg("muted", t.tool)}: ${theme.fg("dim", t.args)}`,
                  0, 0,
                ));
              } else {
                box.addChild(new Text(`  ${theme.fg("muted", t.tool)}: ${theme.fg("dim", t.args)}`, 0, 0));
              }
            }

            if (progress.lastMessage) {
              const preview = progress.lastMessage.length > 100
                ? progress.lastMessage.slice(0, 100) + "…"
                : progress.lastMessage;
              box.addChild(new Text(theme.fg("text", preview), 0, 0));
            }
          }

          // Usage line (always shown)
          const usageParts: string[] = [];
          if (result.usage.turns) usageParts.push(theme.fg("dim", `${result.usage.turns} turn${result.usage.turns !== 1 ? "s" : ""}`));
          if (result.usage.input) usageParts.push(theme.fg("dim", `↑${formatTokens(result.usage.input)}`));
          if (result.usage.output) usageParts.push(theme.fg("dim", `↓${formatTokens(result.usage.output)}`));
          if (result.usage.cacheRead) usageParts.push(theme.fg("dim", `R${formatTokens(result.usage.cacheRead)}`));
          if (result.usage.cacheWrite) usageParts.push(theme.fg("dim", `W${formatTokens(result.usage.cacheWrite)}`));
          if (result.usage.cost) usageParts.push(theme.fg("dim", `$${result.usage.cost.toFixed(4)}`));
          if (progress.tokens > 0) {
            const ctxStr = formatContextUsage(progress.tokens, progress.contextWindow);
            const pct = progress.contextWindow ? (progress.tokens / progress.contextWindow) * 100 : 0;
            const ctxColor = pct > 90 ? "error" : pct > 70 ? "warning" : "dim";
            usageParts.push(theme.fg(ctxColor, ctxStr));
          }
          if (usageParts.length) {
            box.addChild(new Text(usageParts.join(" "), 0, 0));
          }

          if (progress.error) {
            box.addChild(new Text(theme.fg("error", `Error: ${progress.error}`), 0, 0));
          }

          const width = process.stdout.columns || 80;
          const lines = box.render(width);
          lines.push("");
          return lines;
        },
        setExpanded(_expanded: boolean) {
          // Trigger re-render when user toggles expanded state (Ctrl+O)
          if (tuiRef?.requestRender) tuiRef.requestRender();
        },
        invalidate: () => {},
      };
    });
    ui.setStatus(config.name, ui.theme.fg("warning", `⟳ ${config.name}`));
  } catch {
    // ignore — no TUI
  }

  const fireUpdate = throttle(() => {
    lastActivityTime = Date.now();
    progress.durationMs = Date.now() - startTime;
    if (tuiRef?.requestRender) tuiRef.requestRender();
  }, UPDATE_THROTTLE_MS);

  // ── Retry loop — re-spawn on rate-limit errors ───────────────
  let wasAborted = false;
  let lastError = "";

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (signal?.aborted) { wasAborted = true; break; }

    // ── Backoff before retry ──
    if (attempt > 0) {
      const delayMs = Math.min(
        BASE_BACKOFF_MS * Math.pow(2, attempt - 1),
        MAX_BACKOFF_MS,
      ) + Math.random() * 1000;

      progress.lastMessage = `Rate limited — retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempt + 1}/${MAX_RETRIES + 1})`;
      fireUpdate();

      try {
        await sleep(delayMs, signal);
      } catch {
        wasAborted = true;
        break;
      }

      // Reset per-attempt fields (keep accumulated usage)
      result.exitCode = 0;
      result.messages = [];
      result.stderr = "";
      result.errorMessage = undefined;
      result.stopReason = undefined;
      result.model = undefined;
      progress.error = undefined;
      progress.recentTools = [];
      progress.toolCount = 0;
      progress.lastMessage = "";
      progress.status = "running";
      streamingText = "";
      streamingTurns.length = 0;
      currentToolCalls = [];
      lastActivityTime = Date.now();
    }

    // ── Build args and spawn ──
    const piBin = resolvePiBinary();
    let tempDir: string | undefined;

    try {
      tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `pi-subagent-${config.name}-`));

      let args: string[];
      let spawnEnv: NodeJS.ProcessEnv = process.env;

      if (fork) {
        // ── Fork mode: inherit parent context, enforce tools via env guard ──
        let messagePath: string | undefined;
        if (fork.userMessage.length > TASK_INLINE_LIMIT) {
          messagePath = path.join(tempDir, "message.md");
          await fs.promises.writeFile(messagePath, fork.userMessage, { encoding: "utf-8", mode: 0o600 });
        }
        args = buildForkSubagentArgs(
          fork.source,
          fork.ephemeral,
          fork.model,
          fork.userMessage,
          messagePath,
          fork.thinking,
        );
        spawnEnv = {
          ...process.env,
          PI_SUBAGENT_ROLE: fork.role,
          // Presence of this var activates the child's tool_call guard.
          // Omit it when unrestricted so the child runs with the full toolset.
          ...(fork.allowedTools.length > 0
            ? { PI_SUBAGENT_ALLOWED_TOOLS: fork.allowedTools.join(",") }
            : {}),
        };
      } else {
        // ── Isolated mode (default): ephemeral child, specialized system prompt ──
        // replaceSystemPrompt → --system-prompt (swaps pi's generated core).
        // Everything else layers via --append-system-prompt: the agent's
        // appendSystemPrompt, the forwarded parent append (opt-out per agent),
        // then the always-on submit/feedback usage. Fresh session, so no
        // cache-parity concern (unlike fork mode, where it rides the user message).
        let replacePath: string | undefined;
        if (config.replaceSystemPrompt.trim()) {
          replacePath = path.join(tempDir, "system.md");
          await fs.promises.writeFile(replacePath, config.replaceSystemPrompt, { encoding: "utf-8", mode: 0o600 });
        }

        const appendParts: string[] = [];
        if (config.appendSystemPrompt.trim()) appendParts.push(config.appendSystemPrompt.trim());
        if (config.includeParentAppendSystemPrompt && parentAppend.trim()) appendParts.push(parentAppend.trim());
        appendParts.push(FEEDBACK_USAGE);
        const appendPath = path.join(tempDir, "append.md");
        await fs.promises.writeFile(appendPath, appendParts.join("\n\n"), { encoding: "utf-8", mode: 0o600 });

        let taskPath: string | undefined;
        if (task.length > TASK_INLINE_LIMIT) {
          taskPath = path.join(tempDir, "task.md");
          await fs.promises.writeFile(taskPath, `Task: ${task}`, { encoding: "utf-8", mode: 0o600 });
        }

        args = buildSubagentArgs(config, replacePath, appendPath, model, task, taskPath, CHILD_EXTENSION_PATH, thinking);
      }

      const spawnArgs = [piBin.command, ...piBin.baseArgs, ...args];

      let attemptAborted = false;
      let activityCheckTimer: ReturnType<typeof setInterval> | undefined;

      const exitCode: number = await new Promise<number>((resolve) => {
        // Set when the agent calls `submit` — we kill the child (deliverable is
        // already captured from the event below) and treat the run as success.
        let submitted = false;

        const proc = spawn(spawnArgs[0], spawnArgs.slice(1), {
          cwd,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          env: spawnEnv,
        });

        activityCheckTimer = setInterval(() => {
          const elapsed = Date.now() - lastActivityTime;
          if (elapsed > ACTIVITY_TIMEOUT_MS) {
            progress.status = "failed";
            progress.error = `No activity for ${Math.round(elapsed / 1000)}s — process appears stuck`;
            proc.kill("SIGTERM");
            setTimeout(() => !proc.killed && proc.kill("SIGKILL"), 3000);
          }
        }, 30_000);

        let buf = "";
        let stderrBuf = "";

        const processLine = (line: string) => {
          if (!line.trim()) return;
          lastActivityTime = Date.now();
          try {
            const evt = JSON.parse(line) as any;
            progress.durationMs = Date.now() - startTime;

            if (evt.type === "tool_execution_start") {
              // Always-available tools: capture parent-side from the stream.
              // `submit` carries the authoritative final result; `feedback`
              // flags a difficulty to persist + surface to the orchestrator.
              const argText =
                evt.args && typeof evt.args.text === "string" ? evt.args.text : "";
              if (evt.toolName === "submit") {
                if (argText) result.submittedText = argText;
                submitted = true;
                progress.lastMessage = "Final result submitted.";
                fireUpdate();
                // Deliverable captured — stop the child to save tokens/time.
                proc.kill("SIGTERM");
                setTimeout(() => !proc.killed && proc.kill("SIGKILL"), 3000);
                return;
              }
              if (evt.toolName === "feedback") {
                if (argText) result.feedbacks.push(argText);
                progress.lastMessage = "Subagent reported feedback.";
                fireUpdate();
                return;
              }

              progress.toolCount++;
              progress.recentTools.push({
                tool: evt.toolName,
                args: formatToolPreview(evt.toolName, evt.args || {}),
                toolCallId: evt.toolCallId,
                status: "running",
              });
              if (progress.recentTools.length > 20) progress.recentTools = progress.recentTools.slice(-20);
              currentToolCalls.push(evt.toolName);
              fireUpdate();
            }

            if (evt.type === "tool_execution_update") {
              const hit = evt.toolCallId
                ? progress.recentTools.find((t) => t.toolCallId === evt.toolCallId)
                : undefined;
              if (hit && evt.args) hit.args = formatToolPreview(evt.toolName, evt.args);
              fireUpdate();
            }

            if (evt.type === "tool_execution_end") {
              const hit = evt.toolCallId
                ? progress.recentTools.find((t) => t.toolCallId === evt.toolCallId)
                : undefined;
              if (hit) hit.status = "done";
              fireUpdate();
            }

            if (evt.type === "tool_result_end") fireUpdate();

            // Track streaming text from assistant messages
            if (evt.type === "message_update" && evt.assistantMessageEvent) {
              const ame = evt.assistantMessageEvent;
              if (ame.type === "text_delta" && ame.delta) {
                streamingText += ame.delta;
                fireUpdate();
              }
            }

            if (evt.type === "message_end" && evt.message) {
              const msg = evt.message;
              result.messages.push(msg);

              if (msg.role === "assistant") {
                result.usage.turns++;
                const u = msg.usage;
                if (u) {
                  result.usage.input += u.input || 0;
                  result.usage.output += u.output || 0;
                  result.usage.cacheRead += u.cacheRead || 0;
                  result.usage.cacheWrite += u.cacheWrite || 0;
                  result.usage.cost += u.cost?.total || 0;
                  progress.tokens = (u as any).totalTokens ||
                    (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
                  result.usage.contextTokens = progress.tokens;
                }
                if (!result.model && msg.model) result.model = msg.model;
                if (msg.stopReason) result.stopReason = msg.stopReason;
                if (msg.errorMessage) {
                  result.errorMessage = msg.errorMessage;
                  progress.error = msg.errorMessage;
                }

                const text = extractTextFromContent(msg.content);
                if (text) {
                  const proseLines: string[] = [];
                  let inCodeBlock = false;
                  for (const line of text.split("\n")) {
                    if (line.trimStart().startsWith("```")) { inCodeBlock = !inCodeBlock; continue; }
                    if (!inCodeBlock && line.trim()) proseLines.push(line.trim());
                  }
                  if (proseLines.length > 0) progress.lastMessage = proseLines.slice(0, 3).join(" ");
                }

                // Save completed turn for expanded view
                const turnText = streamingText || text || "";
                if (turnText) {
                  streamingTurns.push({
                    role: "assistant",
                    text: turnText,
                    tools: currentToolCalls.length > 0 ? [...currentToolCalls] : undefined,
                  });
                  if (streamingTurns.length > 20) streamingTurns.splice(0, streamingTurns.length - 20);
                }
                streamingText = "";
                currentToolCalls = [];
              }
              fireUpdate();
            }
          } catch { /* non-JSON lines */ }
        };

        proc.stdout.on("data", (d: Buffer) => {
          buf += d.toString();
          const lines = buf.split("\n");
          buf = lines.pop() || "";
          lines.forEach(processLine);
        });

        proc.stderr.on("data", (d: Buffer) => {
          stderrBuf += d.toString();
          // Early detection: if stderr shows a rate-limit error, kill the
          // process immediately so we can retry sooner rather than waiting
          // for it to fail naturally.
          if (!attemptAborted && isRateLimitError(stderrBuf)) {
            progress.lastMessage = "Hit rate limit — restarting soon";
            fireUpdate();
            proc.kill("SIGTERM");
            setTimeout(() => !proc.killed && proc.kill("SIGKILL"), 3000);
          }
        });

        const done = (code: number | null) => {
          if (activityCheckTimer) { clearInterval(activityCheckTimer); activityCheckTimer = undefined; }
          if (buf.trim()) processLine(buf);
          result.stderr = stderrBuf
            .split("\n")
            .filter((line: string) => !line.includes("[dashboard]"))
            .join("\n")
            .trim();
          if (result.stderr) progress.error = result.stderr;
          // A submit-triggered kill is a normal completion, not a failure.
          resolve(submitted ? 0 : (code ?? 1));
        };

        proc.on("close", done);
        proc.on("error", () => {
          if (activityCheckTimer) { clearInterval(activityCheckTimer); activityCheckTimer = undefined; }
          resolve(1);
        });

        if (signal) {
          const kill = () => {
            attemptAborted = true;
            wasAborted = true;
            proc.kill("SIGTERM");
            setTimeout(() => !proc.killed && proc.kill("SIGKILL"), 3000);
          };
          if (signal.aborted) kill();
          else signal.addEventListener("abort", kill, { once: true });
        }
      });

      if (activityCheckTimer) clearInterval(activityCheckTimer);

      if (attemptAborted) throw new Error("Subagent was aborted");

      result.exitCode = exitCode;

      // ── Success? ──
      if (exitCode === 0 && !isRateLimitError(result.stderr, result.errorMessage)) {
        break; // done — success
      }

      // ── Rate limit? Retry ──
      if (isRateLimitError(result.stderr, result.errorMessage) && attempt < MAX_RETRIES) {
        lastError = result.stderr || result.errorMessage || "rate limit";
        continue; // retry next attempt
      }

      // Non-rate-limit error, or out of retries — stop
      break;

    } catch (err) {
      if (err instanceof Error && err.message === "Subagent was aborted") {
        wasAborted = true;
        break;
      }
      // Re-throw unexpected errors
      result.exitCode = 1;
      result.stderr = err instanceof Error ? err.message : String(err);
      progress.error = result.stderr;
      break;
    } finally {
      if (tempDir) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ok */ }
      }
    }
  }

  // ── Final status ──────────────────────────────────────────────
  if (wasAborted) throw new Error("Subagent was aborted");

  progress.status = result.exitCode === 0 && !progress.error ? "completed" : "failed";
  progress.durationMs = Date.now() - startTime;

  // Persist any feedback the agent emitted: transcript + feedback + metadata,
  // so the user can inspect how the subagent behaved and what it needed.
  if (result.feedbacks.length > 0) {
    result.feedbackDir = writeFeedbackRecords({
      role: config.name,
      model: result.model,
      task,
      cwd,
      exitCode: result.exitCode,
      usage: result.usage,
      messages: result.messages,
      feedbacks: result.feedbacks,
      durationMs: progress.durationMs,
    });
  }

  // Truncate large output
  const lastText = progress.lastMessage;
  if (lastText.length > DEFAULT_MAX_BYTES) {
    const truncation = truncateHead(lastText, {
      maxLines: DEFAULT_MAX_LINES,
      maxBytes: DEFAULT_MAX_BYTES,
    });
    if (truncation.truncated) {
      for (let i = result.messages.length - 1; i >= 0; i--) {
        const msg = result.messages[i];
        if (msg.role === "assistant") {
          for (const part of msg.content) {
            if (part.type === "text") { part.text = truncation.content; break; }
          }
          break;
        }
      }
    }
  }

  // Clean up TUI widget and status — subagent is done (completed, failed, or aborted).
  // Skip cleanup if user pressed Stop (widget should stay visible).
  try {
    if (!wasAborted) {
      if (widgetId) ui.setWidget(widgetId, undefined as any);
      ui.setStatus(config.name, undefined as any);
    }
  } catch { /* ignore — no TUI, or already disposed */ }

  return { result, widgetId };
}
