/**
 * pi-your-subagents — configurable, user-extensible subagents for pi.
 *
 * Agents are `.yml` files in ~/.pi/agents (global) and .pi/agents (project,
 * takes precedence). Each becomes an LLM-callable tool that runs a real `pi`
 * child process over the RPC protocol, with a live progress widget and a
 * control panel.
 *
 * This file is only wiring. The layers underneath:
 *   agents/   what an agent IS   — YAML schema, discovery, prompt text
 *   runtime/  how a run WORKS    — RPC client, event reducer, runner, summary
 *   tools/    what the LLM SEES  — agent tools, reporting tools
 *   ui/       what the USER SEES — widget, renderers, control panel
 *
 * The same file also runs INSIDE forked children, where it acts purely as a
 * tool guard (see below).
 */

import * as fs from "node:fs";
import * as path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { ConfigError, SubagentConfig } from "./agents/config";
import {
  DEFAULT_SETTINGS,
  getExtensionConfigDir,
  getGlobalAgentsDir,
  getLocalAgentsDir,
  loadAgentCatalog,
  loadExtensionSettings,
} from "./agents/config";
import { ORCHESTRATION_BLOCK, REPORTING_TOOL_NAMES } from "./agents/prompt";
import { RunRegistry } from "./registry";
import { registerAgentTool } from "./tools/agent-tool";
import { registerReportingTools } from "./tools/reporting-tools";
import { createControlPanel } from "./ui/control-panel";
import {
  BACKGROUND_MESSAGE_TYPE,
  renderBackgroundMessage,
  type SubagentDetails,
} from "./ui/renderers";

export default function (pi: ExtensionAPI) {
  const registry = new RunRegistry();
  let configs: SubagentConfig[] = [];
  let configErrors: ConfigError[] = [];
  let settings = { ...DEFAULT_SETTINGS };
  // The parent's own --append-system-prompt, captured each turn so isolated
  // subagents can inherit it.
  let parentAppend = "";

  // ── Guard mode: this extension running inside a forked child ────────
  // The parent sets PI_SUBAGENT_ALLOWED_TOOLS when it forks. We then block any
  // tool outside the allowlist at call time, which enforces the agent's toolset
  // WITHOUT touching the system prompt — so the child keeps the parent's exact
  // prompt prefix and the provider's cache stays warm. Isolated children are
  // spawned with --no-extensions, so this branch is fork-only by construction.
  const allowedToolsEnv = process.env.PI_SUBAGENT_ALLOWED_TOOLS;
  const isGuardedChild = allowedToolsEnv !== undefined;

  if (isGuardedChild) {
    const allowed = new Set(
      allowedToolsEnv
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    );
    const role = process.env.PI_SUBAGENT_ROLE || "subagent";
    pi.on("tool_call", (event: { toolName: string }) => {
      if (allowed.has(event.toolName)) return undefined;
      if ((REPORTING_TOOL_NAMES as readonly string[]).includes(event.toolName)) return undefined;
      return {
        block: true,
        reason:
          `Tool "${event.toolName}" is disabled for the ${role} subagent. ` +
          `Allowed tools: ${[...allowed].join(", ") || "(none)"}.`,
      };
    });
  } else {
    // ── Parent-only: orchestration guidance ──
    // Skipped in guard mode so a forked child keeps the parent's exact system
    // prompt and isn't told to orchestrate. pi rebuilds the prompt each turn, so
    // appending a constant here never accumulates and stays cache-stable.
    pi.on("before_agent_start", (event: { systemPrompt: string; systemPromptOptions?: { appendSystemPrompt?: string } }) => {
      parentAppend = event.systemPromptOptions?.appendSystemPrompt ?? "";
      if (configs.length === 0) return undefined;
      return { systemPrompt: `${event.systemPrompt}\n\n${ORCHESTRATION_BLOCK}` };
    });
  }

  // ── Background result rendering ──
  pi.registerMessageRenderer(BACKGROUND_MESSAGE_TYPE, (message, options, theme) =>
    renderBackgroundMessage(
      typeof message.content === "string" ? message.content : "",
      message.details as SubagentDetails | undefined,
      options.expanded,
      theme,
    ),
  );

  // ── Registration ────────────────────────────────────────────────────

  // Registration is keyed by tool name on pi's side, so re-registering after a
  // reload replaces the definition instead of duplicating it.
  function registerAll(): void {
    for (const config of configs) {
      registerAgentTool(pi, config, { registry, getParentAppend: () => parentAppend });
    }

    // Registered AFTER the agent tools, in the parent and in forked children
    // alike: they carry no promptSnippet, so they stay out of the system prompt,
    // and registering them on both sides keeps the cached tool-definition block
    // identical — which is what preserves the prompt cache across a fork.
    registerReportingTools(pi);
  }

  function loadConfigs(): void {
    settings = loadExtensionSettings();
    try {
      const catalog = loadAgentCatalog(getGlobalAgentsDir(), getLocalAgentsDir(), settings);
      configs = catalog.configs;
      configErrors = catalog.errors;
    } catch {
      configs = [];
      configErrors = [];
    }
  }

  function registerControlPanel(): void {
    pi.registerShortcut(`ctrl+shift+${settings.keybinding}` as never, {
      description: "Subagent control panel",
      handler: async (ctx) => {
        await ctx.ui.custom(
          (_tui, theme, _keybindings, done: (result: string) => void) =>
            createControlPanel(configs, registry, { theme, done, errors: configErrors }),
          { overlay: true },
        );
      },
    });
  }

  // ── Session start: refresh from disk (the cwd may have changed) ──
  // Agent files that failed to parse are kept in `configErrors` and shown in the
  // control panel, so a typo surfaces instead of an agent silently vanishing.
  pi.on("session_start", async () => {
    ensureConfigDir();
    loadConfigs();
    registerAll();
  });

  // Never leave orphaned children behind: a detached run outliving its session
  // has nothing left to report to, so stop it with the session.
  pi.on("session_shutdown", async () => {
    registry.stopAll();
  });

  // Initial SYNCHRONOUS load. pi (and SDK consumers like createAgentSession)
  // build the session's tool registry at creation — before session_start fires —
  // so tools registered only from session_start would arrive too late. Loading
  // and registering here, in the factory body, is what puts the agent tools in
  // the session; session_start then reloads cwd-aware and re-registers (which is
  // idempotent by tool name).
  loadConfigs();
  registerAll();
  if (!isGuardedChild) registerControlPanel();
}

/** Creates ~/.pi/config/pi-your-subagents/ with a default settings.json. */
function ensureConfigDir(): void {
  const dir = getExtensionConfigDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const settingsPath = path.join(dir, "settings.json");
    if (!fs.existsSync(settingsPath)) {
      fs.writeFileSync(settingsPath, `${JSON.stringify(DEFAULT_SETTINGS, null, 2)}\n`, "utf-8");
    }
  } catch {
    /* settings are optional — defaults apply */
  }
}
