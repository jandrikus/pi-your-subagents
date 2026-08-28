/**
 * The parent's half of the ask tunnel.
 *
 * A subagent that wants to ask the human a question has exactly one synchronous
 * channel out of its process: `ctx.ui.input()`, which pi's RPC mode turns into a
 * blocking `extension_ui_request` (docs/rpc.md). pi-ask-questions packs the
 * whole ask into that request's title behind a marker; we unpack it here, render
 * it, and pack the answer back.
 *
 * The marker and the two symbols below are the entire contract between the
 * packages. It is deliberately duplicated rather than imported: an orchestrator
 * must work whether or not pi-ask-questions is installed, and pinning a
 * dependency in that direction would defeat the point. The source of truth is
 * `pi-ask-questions/extensions/tunnel.ts`; the version in the marker is what
 * makes a mismatch fail cleanly instead of half-parsing.
 */

import type { DialogRequest, DialogResponse } from "./rpc-client";

const TUNNEL_PREFIX = "<<pi-ask/1>>";

/** Where a parent-side pi-ask-questions publishes its renderer. */
const ASK_HOST = Symbol.for("pi-ask-questions/ask-host");

/** One question, as pi-ask-questions normalized it before sending it up. */
export interface AskQuestion {
  id: string;
  label?: string;
  prompt: string;
  type?: "select" | "multiselect" | "text" | "confirm";
  options?: Array<{ value: string; label: string; description?: string }>;
  optional?: boolean;
  default?: string;
}

/** Told to the child, rendered by the host or answered by the orchestrator. */
export interface AskPayload {
  context?: string;
  questions: AskQuestion[];
}

export type AskHost = (payload: AskPayload, ctx: unknown) => Promise<unknown>;

/**
 * The host's answer. Read loosely: it is pi-ask-questions' `AskResult`, but it
 * crossed a package boundary, so only the fields we render are relied on.
 */
export interface AskAnswers {
  outcome?: "answered" | "cancelled" | "unattended";
  answers?: Array<{ id: string; labels?: string[]; values?: string[]; note?: string; skipped?: boolean }>;
}

/** One answered question, flattened for the transcript record. */
export interface AskRecordLine {
  label: string;
  prompt: string;
  answer: string;
  note?: string;
}

/** What a subagent asked and what it was told, as it goes into the session. */
export interface AskRecord {
  agent: string;
  label: string;
  context?: string;
  outcome: "answered" | "cancelled" | "unattended";
  lines: AskRecordLine[];
  waitedMs: number;
  /** Who the subagent actually heard from. */
  answeredBy: "user" | "orchestrator";
}

/** Pairs the questions with their answers, so the record reads on its own. */
export function buildAskRecord(
  entry: { agent: string; label: string; payload: AskPayload; waitedMs: number },
  result: unknown,
  answeredBy: "user" | "orchestrator" = "user",
): AskRecord {
  const answers = (result as AskAnswers | undefined)?.answers ?? [];
  const outcome = (result as AskAnswers | undefined)?.outcome ?? "cancelled";
  const byId = new Map(answers.map((answer) => [answer.id, answer]));

  return {
    agent: entry.agent,
    label: entry.label,
    context: entry.payload.context,
    outcome,
    waitedMs: entry.waitedMs,
    answeredBy,
    lines: entry.payload.questions.map((question, index) => {
      const answer = byId.get(question.id);
      const values = answer?.labels?.length ? answer.labels : (answer?.values ?? []);
      return {
        label: question.label?.trim() || `Q${index + 1}`,
        prompt: question.prompt,
        answer: answer && !answer.skipped && values.length > 0 ? values.join(", ") : "",
        ...(answer?.note ? { note: answer.note } : {}),
      };
    }),
  };
}

/** Sets the environment flag that makes a child tunnel instead of rendering. */
export const ASK_TUNNEL_ENV = "PI_ASK_TUNNEL";

/**
 * Reads a tunnelled ask out of a dialog request, or returns undefined for
 * anything else — a child extension opening an ordinary dialog is still
 * declined, as it always was.
 */
export function readAskRequest(request: DialogRequest): AskPayload | undefined {
  if (request.method !== "input") return undefined;
  const title = request.title;
  if (typeof title !== "string" || !title.startsWith(TUNNEL_PREFIX)) return undefined;
  try {
    const payload = JSON.parse(title.slice(TUNNEL_PREFIX.length)) as AskPayload;
    if (!payload || !Array.isArray(payload.questions) || payload.questions.length === 0) return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

export function askAnswer(result: unknown): DialogResponse {
  return { value: JSON.stringify(result) };
}

/**
 * The installed pi-ask-questions, if there is one. Absent means nobody can
 * render the question: the subagent is told nobody answered, which its own
 * prompt guidelines already tell it to treat as permission to proceed.
 */
export function resolveAskHost(): AskHost | undefined {
  const host = (globalThis as Record<symbol, unknown>)[ASK_HOST];
  return typeof host === "function" ? (host as AskHost) : undefined;
}

/** A short label for the widget and the control panel. */
export function describeAsk(payload: AskPayload): string {
  const first = payload.questions[0];
  const extra = payload.questions.length - 1;
  const head = first.label?.trim() || first.prompt;
  return extra > 0 ? `${head} (+${extra} more)` : head;
}
