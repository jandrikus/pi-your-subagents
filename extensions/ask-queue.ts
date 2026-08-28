/**
 * Questions subagents have put to the user, and the one overlay that answers
 * them.
 *
 * Two constraints shape this:
 *
 *  - Only one overlay can own the screen, but any number of subagents can be
 *    running. So questions queue, FIFO, and are shown one at a time.
 *  - A background subagent's question must not cut across a turn in flight, so
 *    it is parked until the orchestrator is quiet — which is usually the moment
 *    it arrives, since a background run outlives the turn that started it by
 *    minutes. It can also be opened on demand from the control panel.
 *    A foreground question is different: the orchestrator is already blocked on
 *    that tool call, so it is shown immediately.
 *
 * The subagent stays blocked on its side the whole time, which is fine and is
 * the point — the runner holds its watchdogs open while a question is pending.
 */

import {
  type AskPayload,
  type AskRecord,
  askAnswer,
  buildAskRecord,
  describeAsk,
  resolveAskHost,
} from "./runtime/ask-protocol";
import type { DialogResponse } from "./runtime/rpc-client";

export interface AskEntry {
  /** Tool-call id of the run that asked; the key `cancelRun` matches on. */
  runId: string;
  agent: string;
  label: string;
  payload: AskPayload;
  /** Show it as soon as it arrives, rather than waiting for a quiet moment. */
  immediate: boolean;
  /** UI to render against; falls back to the session's when this run has none. */
  ctx?: unknown;
}

interface QueuedAsk extends AskEntry {
  askedAt: number;
  answer: (response: DialogResponse) => void;
}

/** What the widget and the control panel show. */
export interface PendingAsk {
  runId: string;
  agent: string;
  label: string;
  summary: string;
  askedAt: number;
  /** True for the question currently on screen. */
  open: boolean;
}

export interface AskQueueOptions {
  /** Called whenever the pending set changes, so the badge can follow it. */
  onChange?: () => void;
  /**
   * Whether the orchestrator is between turns right now.
   *
   * A background question usually arrives when nothing is running — the parent
   * finished its turn long before the subagent got round to asking — so waiting
   * for the next turn-end event would leave it sitting there until the user
   * typed something. Asking directly is what makes "at the next quiet moment"
   * include "now, because it is already quiet".
   */
  isIdle?: () => boolean;
  /**
   * Called once per question, with what was asked and what it was told.
   *
   * A subagent's ask happens inside a child process that keeps no session of
   * its own, and reaches the parent over a side channel rather than as a tool
   * call — so without this it leaves no trace anywhere. The orchestrator writes
   * it into its own transcript.
   */
  onAnswered?: (record: AskRecord) => void;
}

export class AskQueue {
  private readonly waiting: QueuedAsk[] = [];
  private open: QueuedAsk | undefined;
  /** Session-level UI, for questions from runs that no longer have a turn. */
  private sessionCtx: unknown;
  private readonly onChange: () => void;
  private readonly isIdle: () => boolean;
  private readonly onAnswered: (record: AskRecord) => void;

  constructor(options: AskQueueOptions = {}) {
    this.onChange = options.onChange ?? (() => {});
    this.onAnswered = options.onAnswered ?? (() => {});
    // Default to "busy": a queue with no way to tell holds its questions until
    // something drains it, rather than opening one at an unknown moment.
    this.isIdle = options.isIdle ?? (() => false);
  }

  /** The session's own context, captured once a session exists. */
  setSessionContext(ctx: unknown): void {
    this.sessionCtx = ctx;
  }

  /**
   * Queue a question and resolve when it has been answered, dismissed, or the
   * run it belongs to went away. Never rejects: the caller owes the child
   * exactly one response.
   */
  enqueue(entry: AskEntry): Promise<DialogResponse> {
    return new Promise<DialogResponse>((resolve) => {
      this.waiting.push({ ...entry, askedAt: Date.now(), answer: resolve });
      this.onChange();
      if (entry.immediate || this.isIdle()) void this.drain();
    });
  }

  /** Open the next question if the screen is free. Safe to call at any time. */
  async drain(): Promise<void> {
    if (this.open) return;
    const next = this.waiting.shift();
    if (!next) return;

    this.open = next;
    this.onChange();
    try {
      const host = resolveAskHost();
      const ctx = next.ctx ?? this.sessionCtx;
      if (!host || !ctx) {
        // No pi-ask-questions installed, or no session to render into.
        next.answer({ cancelled: true });
        this.record(next, undefined);
      } else {
        const result = await host(next.payload, ctx);
        next.answer(askAnswer(result));
        this.record(next, result);
      }
    } catch {
      // A renderer that threw must not leave the subagent blocked forever.
      next.answer({ cancelled: true });
      this.record(next, undefined);
    } finally {
      this.open = undefined;
      this.onChange();
    }

    // Someone may have asked while this one was on screen.
    await this.drain();
  }

  /** Never let a broken transcript record break the answer path. */
  private record(entry: QueuedAsk, result: unknown): void {
    try {
      this.onAnswered(buildAskRecord({ ...entry, waitedMs: Date.now() - entry.askedAt }, result));
    } catch {
      /* the answer already reached the subagent; the record is a bonus */
    }
  }

  /**
   * Release every question belonging to a run that has ended.
   *
   * A question already on screen is left alone: the user may be halfway through
   * typing, and taking the overlay away mid-answer is worse than discarding an
   * answer nobody is waiting for.
   */
  cancelRun(runId: string): void {
    let changed = false;
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      if (this.waiting[i].runId !== runId) continue;
      this.waiting.splice(i, 1)[0].answer({ cancelled: true });
      changed = true;
    }
    if (changed) this.onChange();
  }

  pending(): PendingAsk[] {
    const describe = (entry: QueuedAsk, open: boolean): PendingAsk => ({
      runId: entry.runId,
      agent: entry.agent,
      label: entry.label,
      summary: describeAsk(entry.payload),
      askedAt: entry.askedAt,
      open,
    });
    return [
      ...(this.open ? [describe(this.open, true)] : []),
      ...this.waiting.map((entry) => describe(entry, false)),
    ];
  }

  /** Questions from this run that are still waiting or on screen. */
  countFor(runId: string): number {
    const waiting = this.waiting.filter((entry) => entry.runId === runId).length;
    return waiting + (this.open?.runId === runId ? 1 : 0);
  }

  get size(): number {
    return this.waiting.length + (this.open ? 1 : 0);
  }
}
