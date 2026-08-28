/**
 * Questions a subagent put to the ORCHESTRATOR rather than straight to the user.
 *
 * Most of what a subagent gets stuck on, the orchestrator already knows: it
 * holds the user's original request and every decision made since, while the
 * child was started with a task and nothing else. So the default is to ask the
 * orchestrator first, and only reach the human for decisions that are genuinely
 * theirs — which the orchestrator signals by escalating.
 *
 * The parent answers with the `answer_subagent` tool. The child stays blocked
 * throughout; its watchdogs are frozen while a question is outstanding, so this
 * costs it nothing but time.
 *
 * How the question reaches the parent depends on whether it has a tool call
 * open. A foreground run does: its own result is the parent's very next input,
 * so the question rides in there and can be answered in the same turn. A
 * background run does not, so the question is a message that wakes the parent.
 * Splitting the two - telling the parent to answer in a tool result while the
 * question itself follows as a message - has the parent acting before it can
 * see what it is acting on, and a model asked to answer a question it has not
 * been given will escalate it blind.
 *
 * Escalation is deliberately not a relay. `escalate` hands the SAME pending
 * question to the user's overlay and answers the child from there, so the user
 * sees the subagent's own wording and the answer reaches the subagent without
 * passing back through the orchestrator to be paraphrased.
 *
 * One turn, one chance: if the parent ends a turn in which it could have
 * answered, the question escalates by itself (`escalateStale`). A parent that
 * ignores the message, or fails mid-turn, can therefore never strand a child.
 *
 * "could have answered" is the subtle part. A question asked while the parent
 * is mid-turn is not delivered until that turn finishes, so the turn it
 * interrupted does not count — the parent never saw it. Foreground runs hit
 * this every time: the tool call detaches, its own turn ends, and only then is
 * the question delivered. Counting that end would escalate every foreground
 * question before the parent had read it.
 */

import type { AskEntry } from "./ask-queue";
import { type AskPayload, type AskRecord, askAnswer, buildAskRecord } from "./runtime/ask-protocol";
import type { DialogResponse } from "./runtime/rpc-client";

/** One answer as the orchestrator gives it. */
export interface OrchestratorAnswer {
  id: string;
  /** The chosen option's `value`, the text of a free-text answer, or true/false. */
  value?: string;
  /** For multi-select questions. */
  values?: string[];
}

interface PendingAsk {
  /** What the orchestrator names this question in `answer_subagent`. */
  handle: string;
  /** Turn endings to let pass before this counts as ignored. See the note above. */
  grace: number;
  runId: string;
  agent: string;
  label: string;
  payload: AskPayload;
  askedAt: number;
  /** True once it has been given to the user instead. */
  escalated: boolean;
  answer: (response: DialogResponse) => void;
}

export interface AskInboxOptions {
  /** Puts the question in front of the orchestrator. */
  notify: (pending: { handle: string; agent: string; label: string; payload: AskPayload }) => void;
  /** Hands a question to the user's overlay instead, and resolves with their answer. */
  escalateTo: (entry: AskEntry) => Promise<DialogResponse>;
  /** Records the exchange in the orchestrator's transcript. */
  onAnswered?: (record: AskRecord) => void;
  onChange?: () => void;
  /**
   * Whether the orchestrator is mid-turn. A question asked now is delivered
   * only after that turn ends, so that ending is not its chance to answer.
   */
  turnInFlight?: () => boolean;
}

export class AskInbox {
  private readonly pending = new Map<string, PendingAsk>();
  private counter = 0;

  constructor(private readonly options: AskInboxOptions) {}

  /**
   * Put a question to the orchestrator and resolve when it (or, after
   * escalation, the user) answers. Never rejects: the caller owes the child
   * exactly one response.
   */
  open(
    entry: Omit<AskEntry, "immediate">,
    options: { notify?: boolean } = {},
  ): { handle: string; response: Promise<DialogResponse> } {
    const handle = `${entry.agent}#${++this.counter}`;
    // `notify: false` means the caller is putting the question in front of the
    // orchestrator itself, in this very turn - so this turn is its chance, and
    // it gets no grace.
    const notify = options.notify !== false;
    const response = new Promise<DialogResponse>((resolve) => {
      this.pending.set(handle, {
        handle,
        grace: notify && this.options.turnInFlight?.() ? 1 : 0,
        runId: entry.runId,
        agent: entry.agent,
        label: entry.label,
        payload: entry.payload,
        askedAt: Date.now(),
        escalated: false,
        answer: resolve,
      });
      this.options.onChange?.();
      if (notify) {
        this.options.notify({ handle, agent: entry.agent, label: entry.label, payload: entry.payload });
      }
    });
    return { handle, response };
  }

  /** The orchestrator answers from its own knowledge of the task. */
  answer(handle: string, answers: OrchestratorAnswer[]): { ok: true } | { error: string } {
    const pending = this.pending.get(handle);
    if (!pending) return { error: this.unknownHandle(handle) };

    const missing = pending.payload.questions.filter(
      (question) =>
        question.optional !== true && !answers.some((given) => given.id === question.id),
    );
    if (missing.length > 0) {
      return {
        error:
          `Question${missing.length === 1 ? "" : "s"} ${missing.map((q) => `"${q.id}"`).join(", ")} ` +
          `still unanswered. Answer every required question, or escalate the whole ask to the user.`,
      };
    }

    this.pending.delete(handle);
    const result = buildResult(pending.payload, answers);
    pending.answer(askAnswer(result));
    this.record(pending, result, "orchestrator");
    this.options.onChange?.();
    return { ok: true };
  }

  /** The decision is the user's. Hand them the subagent's own question. */
  escalate(handle: string): { ok: true } | { error: string } {
    const pending = this.pending.get(handle);
    if (!pending) return { error: this.unknownHandle(handle) };
    this.pending.delete(handle);
    this.handOver(pending);
    this.options.onChange?.();
    return { ok: true };
  }

  /**
   * Escalate everything the orchestrator was asked but did not answer.
   *
   * Called when the parent's turn ends: it had its chance, and a question left
   * in here would block its subagent indefinitely.
   */
  escalateStale(): number {
    const stale: PendingAsk[] = [];
    for (const [handle, entry] of [...this.pending]) {
      // Not the parent's chance yet: this turn ended before the question
      // reached it.
      if (entry.grace > 0) {
        entry.grace--;
        continue;
      }
      this.pending.delete(handle);
      stale.push(entry);
    }
    for (const entry of stale) this.handOver(entry);
    if (stale.length > 0) this.options.onChange?.();
    return stale.length;
  }

  /** Release questions from a run that has ended. */
  cancelRun(runId: string): void {
    let changed = false;
    for (const [handle, entry] of [...this.pending]) {
      if (entry.runId !== runId) continue;
      this.pending.delete(handle);
      entry.answer({ cancelled: true });
      changed = true;
    }
    if (changed) this.options.onChange?.();
  }

  get size(): number {
    return this.pending.size;
  }

  /** Handles currently awaiting the orchestrator, for the control panel. */
  list(): Array<{ handle: string; label: string; askedAt: number }> {
    return [...this.pending.values()].map(({ handle, label, askedAt }) => ({ handle, label, askedAt }));
  }

  private handOver(pending: PendingAsk): void {
    pending.escalated = true;
    void this.options
      .escalateTo({
        runId: pending.runId,
        agent: pending.agent,
        label: pending.label,
        payload: pending.payload,
        // The orchestrator has stopped waiting on this either way, so there is
        // no turn left to interrupt: show it as soon as the screen is free.
        immediate: true,
      })
      .then((response) => pending.answer(response))
      .catch(() => pending.answer({ cancelled: true }));
  }

  private record(pending: PendingAsk, result: unknown, by: "orchestrator" | "user"): void {
    try {
      this.options.onAnswered?.(
        buildAskRecord({ ...pending, waitedMs: Date.now() - pending.askedAt }, result, by),
      );
    } catch {
      /* the answer already reached the subagent; the record is a bonus */
    }
  }

  private unknownHandle(handle: string): string {
    const known = [...this.pending.keys()];
    return (
      `No subagent is waiting on "${handle}". ` +
      (known.length > 0
        ? `Waiting right now: ${known.join(", ")}.`
        : `Nothing is waiting — it was answered, escalated to the user, or its subagent ended.`)
    );
  }
}

/** Turns the orchestrator's answers into the shape the child's `ask` expects. */
function buildResult(payload: AskPayload, answers: OrchestratorAnswer[]) {
  const byId = new Map(answers.map((answer) => [answer.id, answer]));

  return {
    outcome: "answered" as const,
    answers: payload.questions.map((question) => {
      const given = byId.get(question.id);
      const values = normalizeValues(question, given);
      const options = question.options ?? [];
      return {
        id: question.id,
        values,
        labels: values.map((value) => options.find((o) => o.value === value)?.label ?? value),
        // True whenever the answer is not one of the offered options — free
        // text, or a yes/no, both of which the user could equally have typed.
        wasCustom: values.length > 0 && !values.every((v) => options.some((o) => o.value === v)),
        skipped: values.length === 0,
      };
    }),
  };
}

function normalizeValues(
  question: AskPayload["questions"][number],
  given: OrchestratorAnswer | undefined,
): string[] {
  if (!given) return [];
  const raw = given.values ?? (given.value !== undefined ? [given.value] : []);
  const values = raw.map((value) => String(value).trim()).filter(Boolean);
  if (question.type !== "confirm") return values;
  // A model asked a yes/no question answers in words as often as in booleans.
  return values.map((value) => (/^(true|yes|y)$/i.test(value) ? "true" : "false"));
}
