/**
 * Registers one agent definition as an LLM-callable tool.
 *
 * The tool owns everything around a run: argument schema, execution mode
 * (foreground vs background), fork-source resolution, the live widget, the run
 * registry entry, and how the outcome is phrased for the orchestrator. The run
 * itself belongs to the runner.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { SubagentConfig } from "../agents/config";
import { normalizeThinkingLevel } from "../agents/config";
import { assembleTask, buildDefaultsGuideline, buildForkUserMessage } from "../agents/prompt";
import type { RunRegistry } from "../registry";
import { resolveForkSource, type SessionManagerLike } from "../runtime/fork-source";
import { startSubagentRun, type ForkContext, type RunHandle } from "../runtime/runner";
import { buildRunSummary } from "../runtime/summary";
import type { SubagentResult } from "../runtime/types";
import { createRunWidget, type WidgetUi } from "../ui/widget";
import {
  BACKGROUND_MESSAGE_TYPE,
  pickString,
  renderCall,
  renderResult,
  type SubagentDetails,
} from "../ui/renderers";

export interface AgentToolDeps {
  registry: RunRegistry;
  /** The parent's current `--append-system-prompt`, captured per turn. */
  getParentAppend: () => string;
}

interface ToolContext {
  cwd: string;
  ui?: WidgetUi;
  model?: { id?: string; provider?: string };
  sessionManager?: SessionManagerLike;
}

export function registerAgentTool(pi: ExtensionAPI, config: SubagentConfig, deps: AgentToolDeps): void {
  pi.registerTool({
    name: config.name,
    label: config.label,
    description: config.promptSnippet,
    promptSnippet: config.promptSnippet,
    promptGuidelines: [...config.promptGuidelines, buildDefaultsGuideline(config)],
    parameters: buildParameterSchema(config),

    async execute(toolCallId: string, params: Record<string, unknown>, signal: AbortSignal, _onUpdate: unknown, ctx: ToolContext) {
      const startTime = Date.now();
      const task = assembleTask(config, params);
      const target = pickString(params, ["target", "goal", "query", "topic"]);
      const scope = pickString(params, ["scope", "focus", "context"]);
      const model = config.model || parentModelId(ctx);

      const background = boolArg(params.background, config.background);
      const fork = boolArg(params.fork, config.fork);
      // `thinking` is a string, so it could legitimately be a task parameter —
      // only treat it as the control argument when the agent declares no such param.
      const declaresThinking = config.parameters.some((p) => p.name === "thinking");
      const thinking =
        (!declaresThinking && normalizeThinkingLevel(params.thinking)) || config.thinking;

      // ── Fork context ──
      // A parent with a session file is forked directly; an ephemeral parent has
      // its in-memory branch serialized first. If neither works, run isolated.
      let forkContext: ForkContext | undefined;
      let cleanupFork = () => {};
      if (fork) {
        const source = await resolveForkSource(ctx.sessionManager, ctx.cwd, config.name);
        if (source) {
          cleanupFork = source.cleanup;
          forkContext = {
            source: source.path,
            ephemeral: source.ephemeral,
            allowedTools: config.tools,
            userMessage: buildForkUserMessage(config, task),
          };
        }
      }

      const handle = startSubagentRun({
        config,
        task,
        model,
        thinking,
        parentAppend: deps.getParentAppend(),
        fork: forkContext,
        cwd: ctx.cwd,
        signal,
        startTime,
        createObserver: (state) => createRunWidget(ctx.ui, config, state, startTime),
      });

      deps.registry.add({
        id: toolCallId,
        config,
        target: target || task.slice(0, 60),
        scope,
        model,
        startTime,
        background,
        handle,
        stoppedByUser: false,
      });

      const settle = (result: SubagentResult) => {
        deps.registry.remove(toolCallId);
        cleanupFork();
        const summary = buildRunSummary(result, { label: config.label, target: target || task, scope });
        const details: SubagentDetails = {
          agent: config.name,
          label: config.label,
          task,
          target,
          scope,
          status: result.aborted ? "stopped" : result.exitCode === 0 ? "completed" : "failed",
          result,
        };
        return { summary, details };
      };

      // ── Background: return now, deliver the report in a later turn ──
      if (background) {
        // The session can end (or be replaced) before a detached run finishes —
        // print mode is the common case — so delivery is always best effort.
        const deliver = (content: string, details: SubagentDetails) => {
          try {
            pi.sendMessage(
              { customType: BACKGROUND_MESSAGE_TYPE, content, display: true, details },
              { deliverAs: "followUp", triggerTurn: true },
            );
          } catch {
            /* the session this run belonged to is gone; nothing to deliver to */
          }
        };

        void handle.result
          .then((result) => {
            const { summary, details } = settle(result);
            deliver(summary, details);
          })
          .catch((err: unknown) => {
            deps.registry.remove(toolCallId);
            cleanupFork();
            deliver(`${config.label} failed: ${errorText(err)}`, {
              agent: config.name,
              label: config.label,
              task,
              target,
              scope,
              status: "failed",
            });
          });

        const lines = [
          `${config.label} started${target ? ` for: ${target}` : ""}.`,
          ...(scope ? [`Scope: ${scope}`] : []),
          "",
          `It runs in the background; its report will be delivered automatically when it finishes. ` +
            `End your turn now — do not poll or wait, and do not duplicate the work it is doing. ` +
            `You may spawn other subagents for unrelated work in the meantime.`,
        ];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            agent: config.name,
            label: config.label,
            task,
            target,
            scope,
            status: "started",
          } satisfies SubagentDetails,
        };
      }

      // ── Foreground (default): block and return the report inline ──
      try {
        const { summary, details } = settle(await handle.result);
        return { content: [{ type: "text", text: summary }], details };
      } catch (err) {
        deps.registry.remove(toolCallId);
        cleanupFork();
        return {
          content: [{ type: "text", text: `${config.label} failed: ${errorText(err)}` }],
          details: {
            agent: config.name,
            label: config.label,
            task,
            target,
            scope,
            status: "failed",
          } satisfies SubagentDetails,
        };
      }
    },

    renderCall(args: Record<string, unknown>, theme: unknown) {
      return renderCall(config.label, args, theme);
    },

    renderResult(result: { content?: Array<{ type: string; text?: string }>; details?: unknown }, { expanded }: { expanded: boolean }, theme: unknown) {
      const first = result.content?.[0];
      const fallback = first?.type === "text" ? (first.text ?? "") : "";
      return renderResult(result.details as SubagentDetails | undefined, fallback, expanded, theme);
    },
  } as never);
}

// ── Schema ─────────────────────────────────────────────────────────────

function buildParameterSchema(config: SubagentConfig) {
  const fields: Record<string, unknown> = {};

  for (const param of config.parameters) {
    const schema = Type.String({ description: param.description });
    fields[param.name] = param.required ? schema : Type.Optional(schema);
  }

  // Reserved control arguments, injected unless the agent claims the name.
  if (!("fork" in fields)) {
    fields.fork = Type.Optional(
      Type.Boolean({
        description:
          "Fork the parent conversation so this subagent inherits the full context " +
          `(better task understanding, prompt-cache preserving). Default: ${config.fork}.`,
      }),
    );
  }
  if (!("background" in fields)) {
    fields.background = Type.Optional(
      Type.Boolean({
        description:
          "Run detached and deliver the result in a later turn instead of blocking " +
          `and returning inline. Default: ${config.background}.`,
      }),
    );
  }
  if (!("thinking" in fields)) {
    fields.thinking = Type.Optional(
      Type.String({
        description:
          "Reasoning/thinking level for this run: off, minimal, low, medium, high, xhigh, or max. " +
          `Default: ${config.thinking || "inherit the parent's level"}.`,
      }),
    );
  }

  return Type.Object(fields as Record<string, never>);
}

// ── Helpers ────────────────────────────────────────────────────────────

function boolArg(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function parentModelId(ctx: ToolContext): string | undefined {
  const model = ctx.model;
  if (!model?.id) return undefined;
  return model.provider ? `${model.provider}/${model.id}` : model.id;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type { RunHandle };
