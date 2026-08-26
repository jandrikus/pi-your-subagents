/**
 * pi-your-subagents — Configurable, user-extensible subagents for pi.
 *
 * Discovers agents from ~/.pi/agents/*.yml (global) and .pi/agents/*.yml
 * (local, per-project). Local agents take precedence over global ones with
 * the same name.
 *
 * Each agent is registered as an LLM-callable tool with keyboard shortcuts
 * for a control panel. Subagents run as background pi child processes
 * with live progress widgets.
 *
 * Agent definitions are loaded from the Awesome Agents Library.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import type { ActiveSubagent as ActiveSubagentInfo } from "./control-panel";
import { createControlPanel } from "./control-panel";
import type { SubagentConfig } from "./config";
import {
  getGlobalAgentsDir,
  getLocalAgentsDir,
  getExtensionConfigDir,
  loadExtensionSettings,
  loadAllAgentConfigs,
  assembleTask,
  buildForkUserMessage,
  buildDefaultsGuideline,
  serializeSessionBranch,
  normalizeThinkingLevel,
  FEEDBACK_TOOL_NAMES,
} from "./config";
import { registerFeedbackTools } from "./feedback-tools";
import { runSubagent } from "./subagent-runner";
import type { ForkOptions, SubagentResult } from "./subagent-runner";
import {
  formatTokens,
  formatDuration,
  formatContextUsage,
  formatUsageStats,
  getFinalOutput,
  buildSubagentSummary,
} from "./utils";

// ── General Orchestration Block ────────────────────────────────────────
// Cross-cutting rules on HOW to use subagents — defined once here and injected
// into the parent's system prompt each turn (deterministic → cache-stable) via
// before_agent_start, but only when at least one subagent is registered. It is
// intentionally agent-agnostic: the live roster comes from each tool's
// promptSnippet ("Available tools"), and agent-specific rules come from each
// agent's YAML promptGuidelines ("Guidelines"). This block holds only what is
// common to all subagents, so it never drifts out of sync with what's installed.
const GENERAL_ORCHESTRATION = `## Subagents

You can delegate work to subagents — specialized helpers exposed as the subagent tools listed under "Available tools". Each carries its own guidelines for when and how to use it; follow those.

General rules:
- Delegate focused, well-scoped work (reconnaissance, review, research) to the most specific subagent rather than doing it yourself.
- Give each subagent a complete, self-contained task — it cannot ask you follow-up questions mid-run.
- While a subagent is doing work for you, do not duplicate that work yourself.

When to delegate vs. do it yourself:
- A subagent earns its overhead only when ALL of these hold: the work is genuinely separable, its raw output (file dumps, search results, long traces) would otherwise crowd your own context, and it benefits from a fresh specialized window. If it is not all three, just do the work inline — a subagent runs a full fresh session (~4× the tokens of inline work) and is often slower, not faster. The payoff is context isolation, not speed.
- Match fan-out to the task: one subagent for a focused lookup, two-to-four for a direct comparison, more only for genuinely broad research. Do not spawn a swarm for simple work, and do not delegate something you could answer in a couple of steps yourself.
- Coding work is usually interdependent and parallelizes worse than research — prefer a sequential explore → change → review flow over many parallel coding agents. Read-only reconnaissance (before non-trivial changes) and review (after them) are the strongest fits for delegation.

Every subagent tool accepts three control arguments:
  - \`background\` (default false): when false, the call blocks and the result is returned inline in this turn — use it when you need the answer to continue. When true, the subagent runs detached and its result arrives in a later turn — use it for fire-and-forget work or to run several subagents in parallel. After spawning a background subagent, end your turn; do not poll or wait — you are woken when it finishes.
  - \`fork\` (default false): when true, the subagent inherits this entire conversation as context — use it when the task only makes sense with the full history. When false, it runs isolated with just its own instructions and the task you provide — use it for self-contained work.
  - \`thinking\` (default: the agent's YAML \`thinking\` level, or inherit the parent's): sets the reasoning/thinking level for this subagent's run — \`off\`, \`minimal\`, \`low\`, \`medium\`, \`high\`, \`xhigh\`, or \`max\`. Raise it (\`high\`/\`xhigh\`/\`max\`) for hard analysis, lower it (\`low\`/\`minimal\`/\`off\`) for quick recon or cost savings.`;

// ── Types ──────────────────────────────────────────────────────────────

interface ActiveSubagent {
  controller: AbortController;
  widgetId: string;
  task: string;
  scope: string;
  params: Record<string, string>;
  model?: string;
  stopped: boolean;
  startTime: number;
  config: SubagentConfig;
}

interface SubagentDetails {
  mode: "widget";
  task: string;
  scope: string;
  result?: SubagentResult;
  status?: "started" | "running" | "completed" | "failed";
  error?: string;
  label?: string;
}

// ── Global State ──────────────────────────────────────────────────────

const activeSubagents = new Map<string, ActiveSubagent>();
let loadedConfigs: SubagentConfig[] = [];
// The parent's own --append-system-prompt, captured each turn from
// before_agent_start, so isolated subagents can inherit it (see runSubagent).
let parentAppendSystemPrompt = "";

// ── Main Extension ───────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  // ── Forked-subagent guard mode ──────────────────────────────────
  // When this extension is loaded inside a forked subagent child, the parent
  // sets PI_SUBAGENT_ALLOWED_TOOLS. We then register a tool_call guard that
  // blocks any tool outside the allowlist. This enforces the agent's restricted
  // toolset at runtime WITHOUT touching the system prompt — so the child keeps
  // the parent's exact prompt prefix and the provider's prompt cache stays warm.
  // Isolated (non-fork) children are spawned with --no-extensions, so this
  // extension never loads there and this branch is fork-only by construction.
  const allowedToolsEnv = process.env.PI_SUBAGENT_ALLOWED_TOOLS;
  if (allowedToolsEnv !== undefined) {
    const allowed = new Set(
      allowedToolsEnv.split(",").map((t) => t.trim()).filter(Boolean),
    );
    const role = process.env.PI_SUBAGENT_ROLE || "subagent";
    pi.on("tool_call", (event: any) => {
      if (allowed.has(event.toolName)) return undefined;
      // submit/feedback are always available, independent of the allowlist.
      if ((FEEDBACK_TOOL_NAMES as readonly string[]).includes(event.toolName)) return undefined;
      return {
        block: true,
        reason:
          `Tool "${event.toolName}" is disabled for the ${role} subagent. ` +
          `Allowed tools: ${[...allowed].join(", ") || "(none)"}.`,
      };
    });
  } else {
    // ── Parent-only: inject the general orchestration block ──────────
    // Skipped in guard mode above so a forked child keeps the parent's exact
    // system prompt (cache parity) and isn't told to orchestrate. The block is
    // a constant appended each turn; pi rebuilds the prompt per turn, so this
    // never accumulates and stays cache-stable. Only injected once at least one
    // subagent is registered, so a no-agents install adds nothing.
    pi.on("before_agent_start", (event: any) => {
      // Capture the parent's raw append (not the assembled prompt, so it excludes
      // the orchestration block below) for isolated subagents to inherit.
      parentAppendSystemPrompt = event.systemPromptOptions?.appendSystemPrompt || "";
      if (loadedConfigs.length === 0) return undefined;
      return { systemPrompt: `${event.systemPrompt}\n\n${GENERAL_ORCHESTRATION}` };
    });
  }

  // ── Session Start: Sync agents, load configs ──
  pi.on("session_start", async () => {
    const globalAgentsDir = getGlobalAgentsDir();
    const extConfigDir = getExtensionConfigDir();

    // Ensure extension config dir exists
    try { fs.mkdirSync(extConfigDir, { recursive: true }); } catch { /* ok */ }

    // Create default settings.json if it doesn't exist
    const settingsPath = path.join(extConfigDir, "settings.json");
    if (!fs.existsSync(settingsPath)) {
      fs.writeFileSync(settingsPath, JSON.stringify({ keybinding: 1 }, null, 2) + "\n", "utf-8");
    }

    // Load all discovered agent configs (global + local, local takes precedence)
    const localAgentsDir = getLocalAgentsDir();
    loadedConfigs = loadAllAgentConfigs(globalAgentsDir, localAgentsDir);

    // Register/re-register all tools and control panel
    registerAll();
  });

  // ── Message Renderer ────────────────────────────────────────────
  pi.registerMessageRenderer("subagent-result", (message: any, options: any, theme: any) => {
    const { expanded } = options;
    const details = message.details as SubagentDetails | undefined;

    const mdTheme = getMarkdownTheme();
    const isError = details?.result?.exitCode !== 0;
    const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
    const agentLabel = details?.label || "subagent";
    let text = `${icon} ${theme.fg("toolTitle", theme.bold(agentLabel))} ${theme.fg("accent", isError ? "failed" : "completed")}`;

    if (details?.result?.usage) {
      const usageStr = formatUsageStats(details.result.usage, details.result.model);
      if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
    }

    if (expanded && message.content) {
      const box = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
      box.addChild(new Text(text, 0, 0));
      box.addChild(new Spacer(1));
      box.addChild(new Markdown(message.content, 0, 0, mdTheme));
      return box;
    }

    const preview = message.content?.split("\n").slice(0, 5).join("\n") || "(no content)";
    text += `\n${theme.fg("text", preview)}`;

    const box = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
    box.addChild(new Text(text, 0, 0));
    return box;
  });

  // ── Dynamic Tool Registration ──────────────────────────────────

  // store registered tools per config so we can re-register on reload
  function registerToolsForConfig(config: SubagentConfig) {
    // Build TypeBox schema from config parameters
    const schemaFields: Record<string, any> = {};
    for (const p of config.parameters) {
      if (p.required) {
        schemaFields[p.name] = Type.String({ description: p.description });
      } else {
        schemaFields[p.name] = Type.Optional(Type.String({ description: p.description }));
      }
    }

    // Reserved control params — injected unless the agent already defines them.
    if (!("fork" in schemaFields)) {
      schemaFields.fork = Type.Optional(Type.Boolean({
        description:
          `Fork the parent conversation so this subagent inherits the full context ` +
          `(better task understanding, prompt-cache preserving). Default: ${config.fork}.`,
      }));
    }
    if (!("background" in schemaFields)) {
      schemaFields.background = Type.Optional(Type.Boolean({
        description:
          `Run detached and deliver the result in a later turn instead of blocking ` +
          `and returning inline. Default: ${config.background}.`,
      }));
    }
    if (!("thinking" in schemaFields)) {
      schemaFields.thinking = Type.Optional(Type.String({
        description:
          `Reasoning/thinking level for this run: off, minimal, low, medium, high, xhigh, or max. ` +
          `Default: ${config.thinking || "inherit the parent's level"}.`,
      }));
    }

    const toolName = config.name;

    pi.registerTool({
      name: toolName,
      label: config.label,
      description: config.promptSnippet,
      promptSnippet: config.promptSnippet,
      // Append a computed line describing this agent's fork/background defaults,
      // derived from the actual config so it always matches the real behavior.
      promptGuidelines: [...config.promptGuidelines, buildDefaultsGuideline(config)],
      parameters: Type.Object(schemaFields),
      async execute(toolCallId: any, params: any, signal: any, _onUpdate: any, ctx: any) {
        const parentAppend = parentAppendSystemPrompt;
        // Empty model in YAML → inherit the parent agent's current model
        // (ctx.model is what the parent is running right now).
        const pm = ctx.model as any;
        const parentModel = pm ? (pm.provider ? `${pm.provider}/${pm.id}` : pm.id) : undefined;
        const model = config.model || parentModel;
        const startTime = Date.now();
        const task = assembleTask(config, params as Record<string, string>);

        // Resolve the reserved control flags (per-call arg overrides YAML default).
        const effFork = typeof params.fork === "boolean" ? params.fork : config.fork;
        const effBackground =
          typeof params.background === "boolean" ? params.background : config.background;
        // Reserved `thinking` control arg — only consumed when the agent does not
        // declare its own `thinking` task parameter (a string could otherwise be
        // a legitimate task param, unlike the boolean fork/background controls).
        const declaresThinkingParam = config.parameters.some((p) => p.name === "thinking");
        const perCallThinking = normalizeThinkingLevel(typeof params.thinking === "string" ? params.thinking : "");
        const effThinking =
          !declaresThinkingParam && perCallThinking ? perCallThinking : config.thinking;

        // Determine "scope" for control panel display — best effort from params
        const scope = params.scope || params.context || "";
        const target = params.target || params.goal || "";

        // ── Resolve fork context ──
        // file present  → fork the saved session (child persists in project dir)
        // no file       → serialize the in-memory branch to a temp source, child
        //                 stays ephemeral. Either failure path falls back to the
        //                 isolated (non-fork) run.
        let forkOpts: ForkOptions | undefined;
        let cleanupForkSource: (() => void) | undefined;
        if (effFork) {
          const sm = ctx.sessionManager;
          // Reuse the parent's exact provider/id so the forked child rebuilds the
          // same request prefix the parent cached. Already resolved above as `model`
          // (config.model || parent's current model).
          const forkModel = model;
          let source: string | undefined;
          let ephemeral = false;

          const file = sm?.getSessionFile?.();
          if (file) {
            source = file;
          } else if (sm?.getBranch) {
            try {
              const entries = [...sm.getBranch()].sort((a: any, b: any) =>
                String(a.timestamp).localeCompare(String(b.timestamp)),
              );
              const text = serializeSessionBranch({
                sessionId: sm.getSessionId?.() || randomUUID(),
                cwd: sm.getCwd?.() || ctx.cwd,
                timestamp: new Date().toISOString(),
                entries,
              });
              const dir = await fs.promises.mkdtemp(
                path.join(os.tmpdir(), `pi-fork-src-${config.name}-`),
              );
              source = path.join(dir, "parent.jsonl");
              await fs.promises.writeFile(source, text, { encoding: "utf-8", mode: 0o600 });
              ephemeral = true;
              cleanupForkSource = () => {
                try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ok */ }
              };
            } catch {
              source = undefined; // fall back to isolated mode
            }
          }

          if (source) {
            forkOpts = {
              source,
              ephemeral,
              model: forkModel,
              allowedTools: config.tools,
              role: config.name,
              userMessage: buildForkUserMessage(config, task),
              thinking: effThinking,
            };
          }
        }

        const controller = new AbortController();
        if (signal) {
          if (signal.aborted) controller.abort();
          else signal.addEventListener("abort", () => controller.abort(), { once: true });
        }

        const subagentId = toolCallId;
        activeSubagents.set(subagentId, {
          controller,
          widgetId: "",
          task,
          scope,
          params: { target, scope, ...params },
          model,
          stopped: false,
          startTime,
          config,
        });

        // ── Background mode: detached run, result delivered in a later turn ──
        if (effBackground) {
          (async () => {
            try {
              const { result, widgetId } = await runSubagent(
                config, parentAppend, model, effThinking, task,
                controller.signal, ctx.cwd, startTime, ctx.ui, forkOpts,
              );

              const entry = activeSubagents.get(subagentId);
              if (entry) entry.widgetId = widgetId;

              const summary = buildSubagentSummary(result, config.label, target, scope);
              const isError = result.exitCode !== 0;

              pi.sendMessage({
                customType: "subagent-result",
                content: summary,
                display: true,
                details: {
                  mode: "widget", task, scope, result,
                  status: isError ? "failed" : "completed",
                  label: config.label,
                } as SubagentDetails,
              }, { deliverAs: "followUp", triggerTurn: true });
            } catch (err) {
              const entry = activeSubagents.get(subagentId);

              if (entry?.stopped) {
                pi.sendMessage({
                  customType: "subagent-result",
                  content: `The ${config.label} was stopped by the user.`,
                  display: true,
                  details: { mode: "widget", task, scope, status: "failed", label: config.label } as SubagentDetails,
                }, { deliverAs: "followUp", triggerTurn: true });
                return;
              }

              pi.sendMessage({
                customType: "subagent-result",
                content: `${config.label} failed: ${err instanceof Error ? err.message : String(err)}`,
                display: true,
                details: { mode: "widget", task, scope, status: "failed", label: config.label } as SubagentDetails,
              }, { deliverAs: "followUp", triggerTurn: true });
            } finally {
              activeSubagents.delete(subagentId);
              if (cleanupForkSource) cleanupForkSource();
            }
          })();

          const statusLines = [
            `${config.label} started for: ${target}`,
            ...(scope ? [`Scope: ${scope}`] : []),
            "",
            `The ${config.name} is running in the background. Results will be delivered automatically when complete.`,
          ];
          if (toolName !== "research") {
            statusLines.push("Do NOT read, grep, or explore files yourself while the subagent is working — it is doing that for you.");
            statusLines.push("You may spawn additional subagents for unrelated targets in parallel.");
          }

          return {
            content: [{ type: "text", text: statusLines.join("\n") }],
            details: { mode: "widget", task, scope, status: "started", label: config.label } as SubagentDetails,
          };
        }

        // ── Foreground mode (default): block, return the result inline ──
        try {
          const { result, widgetId } = await runSubagent(
            config, parentAppend, model, effThinking, task,
            controller.signal, ctx.cwd, startTime, ctx.ui, forkOpts,
          );

          const entry = activeSubagents.get(subagentId);
          if (entry) entry.widgetId = widgetId;

          const summary = buildSubagentSummary(result, config.label, target, scope);
          const isError = result.exitCode !== 0;

          return {
            content: [{ type: "text", text: summary }],
            details: {
              mode: "widget", task, scope, result,
              status: isError ? "failed" : "completed",
              label: config.label,
            } as SubagentDetails,
          };
        } catch (err) {
          const entry = activeSubagents.get(subagentId);
          const stopped = entry?.stopped;
          const content = stopped
            ? `The ${config.label} was stopped by the user.`
            : `${config.label} failed: ${err instanceof Error ? err.message : String(err)}`;
          return {
            content: [{ type: "text", text: content }],
            details: { mode: "widget", task, scope, status: "failed", label: config.label } as SubagentDetails,
          };
        } finally {
          activeSubagents.delete(subagentId);
          if (cleanupForkSource) cleanupForkSource();
        }
      },

      renderCall(args: any, theme: any) {
        const target = args.target || args.goal || "...";
        const scope = args.scope || args.context || "";
        const preview = target.length > 40 ? `${target.slice(0, 40)}...` : target;

        let text = theme.fg("toolTitle", theme.bold(`${config.label} `));
        text += theme.fg("accent", preview);
        if (scope) text += theme.fg("muted", ` [${scope}]`);

        if (args.context && args.context !== args.scope) {
          const contextPreview = args.context.length > 50 ? `${args.context.slice(0, 50)}...` : args.context;
          text += `\n  ${theme.fg("dim", contextPreview)}`;
        }

        return new Text(text, 0, 0);
      },

      renderResult(result: any, { expanded }: any, theme: any) {
        const details = result.details as SubagentDetails | undefined;
        const label = details?.label || config.label;

        if (!details) {
          const text = result.content?.[0];
          return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
        }

        if (details.status === "started") {
          const target = details.task || "";
          const scope = details.scope || "";
          const c = new Container();

          c.addChild(new Text(
            theme.fg("warning", "⟳ ") +
              theme.fg("toolTitle", theme.bold(label)) +
              theme.fg("accent", " — running in background"),
            0, 0,
          ));

          if (target) c.addChild(new Text(theme.fg("dim", "  Target: ") + theme.fg("text", target), 0, 0));
          if (scope) c.addChild(new Text(theme.fg("dim", "  Scope:  ") + theme.fg("text", scope), 0, 0));

          c.addChild(new Spacer(1));
          c.addChild(new Text(
            theme.fg("warning", `Waiting for ${label} results — results will appear when complete.`),
            0, 0,
          ));

          return c;
        }

        const mdTheme = getMarkdownTheme();

        if (!details.result) {
          const text = result.content?.[0];
          return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
        }

        const r = details.result;
        const prog = r.progress;
        const isError = r.exitCode !== 0;
        const icon = isError
          ? theme.fg("error", "✗")
          : theme.fg("success", "✓");
        const finalOutput = (r as any).submittedText || getFinalOutput(r.messages);

        if (expanded) {
          const container = new Container();

          const modelStr = r.model ? ` (${r.model})` : "";
          const stats = `${prog.toolCount} tools · ${formatDuration(prog.durationMs)}`;
          let header = `${icon} ${theme.fg("toolTitle", theme.bold(label))}${theme.fg("dim", modelStr)} — ${theme.fg("dim", stats)}`;
          if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
          container.addChild(new Text(header, 0, 0));

          if (isError && (r.errorMessage || prog.error)) {
            container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage || prog.error}`), 0, 0));
          }

          if (prog.recentTools.length > 0) {
            container.addChild(new Spacer(1));
            for (const t of prog.recentTools.slice(-10)) {
              const statusIcon = t.status === "running" ? theme.fg("warning", "▸") : theme.fg("muted", "  ");
              container.addChild(new Text(
                `${statusIcon} ${theme.fg("muted", t.tool)}: ${theme.fg("dim", t.args)}`,
                0, 0,
              ));
            }
          }

          if (prog.lastMessage) {
            container.addChild(new Spacer(1));
            container.addChild(new Text(theme.fg("text", prog.lastMessage), 0, 0));
          }

          if (finalOutput) {
            container.addChild(new Spacer(1));
            container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
          } else {
            container.addChild(new Spacer(1));
            container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
          }

          container.addChild(new Spacer(1));
          const usageParts: string[] = [];
          if (r.usage.turns) usageParts.push(theme.fg("dim", `${r.usage.turns} turn${r.usage.turns > 1 ? "s" : ""}`));
          if (r.usage.input) usageParts.push(theme.fg("dim", `↑${formatTokens(r.usage.input)}`));
          if (r.usage.output) usageParts.push(theme.fg("dim", `↓${formatTokens(r.usage.output)}`));
          if (r.usage.cacheRead) usageParts.push(theme.fg("dim", `R${formatTokens(r.usage.cacheRead)}`));
          if (r.usage.cacheWrite) usageParts.push(theme.fg("dim", `W${formatTokens(r.usage.cacheWrite)}`));
          if (r.usage.cost) usageParts.push(theme.fg("dim", `$${r.usage.cost.toFixed(4)}`));
          if (prog.tokens > 0 && prog.contextWindow) {
            const ctxStr = formatContextUsage(prog.tokens, prog.contextWindow);
            const pct = (prog.tokens / prog.contextWindow) * 100;
            const coloredCtx = pct > 90
              ? theme.fg("error", ctxStr)
              : pct > 70
                ? theme.fg("warning", ctxStr)
                : theme.fg("dim", ctxStr);
            usageParts.push(coloredCtx);
          }
          if (usageParts.length) container.addChild(new Text(usageParts.join(" "), 0, 0));

          return container;
        }

        // Collapsed view
        const modelStr = r.model ? ` (${r.model})` : "";
        const stats = `${prog.toolCount} tools · ${formatDuration(prog.durationMs)}`;
        let compact = `${icon} ${theme.fg("toolTitle", theme.bold(label))}${theme.fg("dim", modelStr)} — ${theme.fg("dim", stats)}`;
        if (finalOutput) {
          const preview = finalOutput.split("\n").slice(0, 5).join("\n");
          compact += `\n${theme.fg("text", preview)}`;
        }
        const c2 = new Container();
        c2.addChild(new Text(compact, 0, 0));
        return c2;
      },
    });
  }

  // ── Control Panel Shortcut ─────────────────────────────────────

  function registerControlPanel() {
    const settings = loadExtensionSettings();
    const keybindingNum = settings.keybinding ?? 1;

    pi.registerShortcut(`ctrl+shift+${keybindingNum}` as any, {
      description: "Subagent control panel",
      handler: async (ctx: any) => {
        await (ctx.ui.custom as any)((tui: any, theme: any, _keybindings: any, done: any) => {
          // Build ActiveSubagent entries for the panel
          const panelAgents = new Map<string, ActiveSubagentInfo>();
          for (const [id, entry] of activeSubagents) {
            panelAgents.set(id, {
              name: entry.config.label,
              target: entry.params.target || entry.params.goal || "",
              scope: entry.scope,
              startTime: entry.startTime,
              model: entry.model,
              stopped: entry.stopped,
              abort: () => entry.controller.abort(),
            });
          }

          return createControlPanel(loadedConfigs, panelAgents, { theme, done });
        }, { overlay: true });
      },
    });
  }

  // ── Register all discovered agents ──
  // Called after configs are loaded. The session_start handler above
  // populates loadedConfigs. Since session_start fires before tools
  // are registered, this works.
  const registerAll = () => {
    for (const config of loadedConfigs) {
      registerToolsForConfig(config);
    }
    // Register the always-available submit/feedback tools AFTER the agent tools,
    // in both the parent and forked children (this factory runs in both). They
    // carry no promptSnippet/guidelines, so they stay out of the system prompt;
    // registering them on the parent too keeps the cached tool-definitions block
    // identical to a forked child's, preserving the prompt cache.
    registerFeedbackTools(pi);
    if (loadedConfigs.length > 0) {
      registerControlPanel();
    }
  };

  // Initial SYNCHRONOUS load + register. pi (and SDK consumers like
  // createAgentSession) build the session's tool registry at creation — before
  // session_start fires — so tools registered only from session_start/setTimeout
  // arrive too late to enter the session. Loading configs and registering here,
  // in the factory body, is the standard pattern and ensures the agent tools
  // exist immediately. The session_start handler above reloads (cwd-aware) and
  // re-registers; re-registration by name is idempotent.
  try {
    loadedConfigs = loadAllAgentConfigs(getGlobalAgentsDir(), getLocalAgentsDir());
  } catch {
    loadedConfigs = [];
  }
  registerAll();
}
