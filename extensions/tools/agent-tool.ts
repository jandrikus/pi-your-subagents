/**
 * Registers one agent definition as an LLM-callable tool.
 *
 * The tool owns everything around a run: argument schema, execution mode
 * (foreground vs background), fork-source resolution, the live widget, the run
 * registry entry, and how the outcome is phrased for the orchestrator. The run
 * itself belongs to the runner.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { SubagentConfig } from "../agents/config";
import { ASK_TOOL_NAME, normalizeThinkingLevel } from "../agents/config";
import { assembleTask, buildDefaultsGuideline, buildForkUserMessage, buildQuestionMessage } from "../agents/prompt";
import type { AskInbox } from "../ask-inbox";
import type { AskQueue } from "../ask-queue";
import type { RunRegistry } from "../registry";
import { readAskRequest } from "../runtime/ask-protocol";
import { resolveForkSource, type SessionManagerLike } from "../runtime/fork-source";
import type { DialogRequest, DialogResponse } from "../runtime/rpc-client";
import type { PiBinary } from "../runtime/args";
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
  /** Questions subagents put to the user, and the overlay that answers them. */
  askQueue: AskQueue;
  /** Questions subagents put to the orchestrator first. */
  askInbox: AskInbox;
  /** Override the `pi` entry point to spawn (tests inject a stand-in child). */
  piBinary?: PiBinary;
}

interface ToolContext {
  cwd: string;
  ui?: WidgetUi;
  model?: { id?: string; provider?: string };
  sessionManager?: SessionManagerLike & { getSessionDir?: () => string | undefined };
}

/**
 * Where a subagent writes its own transcript: a `subagents/` folder beside the
 * orchestrator's sessions, so a run's children are findable from the run.
 *
 * A subfolder rather than the directory itself because pi's session discovery
 * reads `*.jsonl` from one level and does not recurse — subagent transcripts
 * stay out of `/resume` while remaining exactly where you would look for them.
 * Returns undefined when the parent keeps no sessions either; the child then
 * runs ephemerally, as it always did.
 */
function subagentSessionDir(ctx: ToolContext): string | undefined {
  const parentDir = ctx.sessionManager?.getSessionDir?.();
  if (!parentDir) return undefined;
  const dir = join(parentDir, "subagents");
  try {
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return undefined; // unwritable: run ephemerally rather than fail the run
  }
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
      const asksOrchestrator = config.tools.includes(ASK_TOOL_NAME) && config.askRoute === "orchestrator";

      // A foreground run blocks this tool call until the child is done, which
      // leaves the orchestrator unable to take the turn it would need to answer
      // a question. So the first question detaches the run: we return now, the
      // orchestrator answers on its next turn, and the report arrives later
      // exactly as a background run's would. Runs that never ask are unaffected.
      let detach: ((question: string) => void) | undefined;
      /** Resolves with the question text to hand back, once one is asked. */
      const detached = new Promise<string>((resolve) => {
        detach = resolve;
      });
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
        piBinary: deps.piBinary,
        sessionDir: subagentSessionDir(ctx),
        createObserver: (state) => createRunWidget(ctx.ui, config, state, startTime),
        onDialog: config.tools.includes(ASK_TOOL_NAME)
          ? (dialog: DialogRequest): Promise<DialogResponse> => {
              const payload = readAskRequest(dialog);
              // Any other dialog from a child extension is declined, as before:
              // only the ask tunnel has somewhere to go.
              if (!payload) return Promise.resolve({ cancelled: true } as DialogResponse);
              const target = { runId: toolCallId, agent: config.name, label: config.label, payload };

              if (asksOrchestrator) {
                // A foreground call's own result is the orchestrator's next
                // input, so the question travels in it rather than as a message
                // that would arrive after the orchestrator had already acted.
                // A background run has no open call, so it gets the message.
                const inline = !background;
                const { handle, response } = deps.askInbox.open(target, { notify: !inline });
                if (inline) {
                  detach?.(
                    buildQuestionMessage({
                      handle,
                      label: config.label,
                      context: payload.context,
                      questions: payload.questions,
                    }),
                  );
                }
                return response;
              }

              return deps.askQueue.enqueue({
                ...target,
                // Foreground: the orchestrator is already blocked on this call,
                // so nothing is interrupted by showing the question now.
                // Background: park it for the next quiet moment.
                immediate: !background,
                ctx: background ? undefined : ctx,
              });
            }
          : undefined,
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
        deps.askQueue.cancelRun(toolCallId);
        deps.askInbox.cancelRun(toolCallId);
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

      /** Deliver the report in a later turn instead of returning it here. */
      const deliverLater = () => {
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
            deps.askQueue.cancelRun(toolCallId);
            deps.askInbox.cancelRun(toolCallId);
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
      };

      const startedResult = (lines: string[]) => ({
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          agent: config.name,
          label: config.label,
          task,
          target,
          scope,
          status: "started",
        } satisfies SubagentDetails,
      });

      // ── Background: return now, deliver the report in a later turn ──
      if (background) {
        deliverLater();
        return startedResult([
          `${config.label} started${target ? ` for: ${target}` : ""}.`,
          ...(scope ? [`Scope: ${scope}`] : []),
          "",
          `It runs in the background; its report will be delivered automatically when it finishes. ` +
            `End your turn now — do not poll or wait, and do not duplicate the work it is doing. ` +
            `You may spawn other subagents for unrelated work in the meantime.`,
        ]);
      }

      // ── Foreground (default): block and return the report inline ──
      try {
        const outcome = await Promise.race([
          handle.result.then((result) => ({ result })),
          detached.then((question) => ({ question })),
        ]);

        // It asked something. Answering needs a turn, and a turn cannot start
        // while this call is open, so hand the turn back with the question in
        // hand and let the run finish detached.
        if ("question" in outcome) {
          deliverLater();
          return startedResult([
            outcome.question,
            "",
            `The run continues in the background either way, and its report will be delivered when it ` +
              `finishes. Do not poll, wait, or redo its work.`,
          ]);
        }

        const { summary, details } = settle(outcome.result);
        return { content: [{ type: "text", text: summary }], details };
      } catch (err) {
        deps.registry.remove(toolCallId);
        deps.askQueue.cancelRun(toolCallId);
        deps.askInbox.cancelRun(toolCallId);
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
  // `fork` is withheld from an agent that can `ask`: registering the ask tool
  // changes the child's system prompt, which a fork must keep byte-identical to
  // the parent's. The YAML default is rejected at load for the same reason, so
  // between the two an ask-capable agent can never end up forked.
  if (!("fork" in fields) && !config.tools.includes(ASK_TOOL_NAME)) {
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
