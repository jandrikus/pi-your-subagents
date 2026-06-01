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
import * as path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, Text, Key, matchesKey } from "@earendil-works/pi-tui";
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
} from "./config";
import { runSubagent } from "./subagent-runner";
import type { SubagentProgress, SubagentResult } from "./subagent-runner";
import {
  formatTokens,
  formatDuration,
  formatContextUsage,
  formatUsageStats,
  extractTextFromContent,
  getFinalOutput,
  buildSubagentSummary,
} from "./utils";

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

// ── Main Extension ───────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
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

    const toolName = config.name;

    pi.registerTool({
      name: toolName,
      label: config.label,
      description: config.promptSnippet,
      promptSnippet: config.promptSnippet,
      promptGuidelines: config.promptGuidelines,
      parameters: Type.Object(schemaFields),
      async execute(toolCallId: any, params: any, signal: any, _onUpdate: any, ctx: any) {
        const systemPrompt = config.systemPrompt;
        const model = config.model || undefined;
        const startTime = Date.now();
        const task = assembleTask(config, params as Record<string, string>);

        // Determine "scope" for control panel display — best effort from params
        const scope = params.scope || params.context || "";
        const target = params.target || params.goal || "";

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

        (async () => {
          try {
            const { result, widgetId } = await runSubagent(
              config,
              systemPrompt,
              model,
              task,
              controller.signal,
              ctx.cwd,
              startTime,
              ctx.ui,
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
                mode: "widget",
                task,
                scope,
                result,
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
          }
        })();

        const statusLines = [
          `${config.label} started for: ${target}`,
          `Scope: ${scope}`,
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
        const finalOutput = getFinalOutput(r.messages);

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
    if (loadedConfigs.length > 0) {
      registerControlPanel();
    }
  };

  // Register on next tick — session_start may not have fired yet
  // if this is the initial load.
  setTimeout(registerAll, 0);
}
