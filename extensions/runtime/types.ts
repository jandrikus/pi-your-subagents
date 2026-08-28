/** Shared runtime types: what a subagent run accumulates and what it returns. */

export interface RunUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** Current context-window occupancy of the child session. */
  contextTokens: number;
  contextWindow?: number;
  turns: number;
}

export type RunStatus = "pending" | "running" | "retrying" | "compacting" | "completed" | "failed";

export interface ToolActivity {
  toolCallId?: string;
  tool: string;
  args: string;
  status: "running" | "done";
}

export interface RetryState {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  errorMessage?: string;
}

/** Live, mutable view of a run — read by the widget, written by the event reducer. */
export interface RunProgress {
  status: RunStatus;
  /** Ring buffer of the most recent child tool calls. */
  recentTools: ToolActivity[];
  toolCount: number;
  durationMs: number;
  /** Short human-readable line describing what the child is doing right now. */
  lastMessage: string;
  /** Text currently streaming from the child's assistant message. */
  streamingText: string;
  /** Completed assistant turns, for the expanded widget view. */
  turns: Array<{ text: string; tools: string[] }>;
  retry?: RetryState;
  error?: string;
  /**
   * Blocking questions the child has put to the orchestrator and we have not
   * answered yet. Non-zero means the subagent is deliberately silent: it is
   * waiting on a human, not stuck, and the idle watchdog must not fire.
   */
  pendingDialogs: number;
}

export interface SubagentResult {
  task: string;
  /** 0 = the run produced a result; non-zero = it failed or was cut short. */
  exitCode: number;
  /** Messages the child generated, reconstructed from the event stream. */
  messages: unknown[];
  /** Diagnostics: child stderr plus extension errors, trimmed. */
  stderr: string;
  usage: RunUsage;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  progress: RunProgress;
  /** Final result delivered through the `submit` tool, if the agent used it. */
  submittedText?: string;
  /** Texts the agent reported through the `feedback` tool during the run. */
  feedbacks: string[];
  /** Folder where this run's feedback + transcript was persisted, if any. */
  feedbackDir?: string;
  /** Number of times the agent had to be nudged to call `submit`. */
  nudges: number;
  /** The child's own transcript, when it kept one. Reported for traceability. */
  sessionFile?: string;
  sessionId?: string;
  /** True when the run was cut short by the user or a timeout. */
  aborted: boolean;
}

/** Sink the runner reports progress to. The TUI widget is one implementation. */
export interface RunObserver {
  /** Called (throttled) whenever the run state changed. */
  update(): void;
  /** Called once when the run ends, whatever the outcome. */
  dispose(): void;
}

export const NULL_OBSERVER: RunObserver = { update() {}, dispose() {} };
