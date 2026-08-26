/** In-flight subagent runs, shared between the tool layer and the control panel. */

import type { SubagentConfig } from "./agents/config";
import type { RunHandle } from "./runtime/runner";

export interface ActiveRun {
  id: string;
  config: SubagentConfig;
  /** Short label of what this run was pointed at. */
  target: string;
  scope: string;
  model?: string;
  startTime: number;
  background: boolean;
  handle: RunHandle;
  /** True once the user stopped this run from the control panel. */
  stoppedByUser: boolean;
}

export class RunRegistry {
  private readonly runs = new Map<string, ActiveRun>();

  add(run: ActiveRun): void {
    this.runs.set(run.id, run);
  }

  remove(id: string): void {
    this.runs.delete(id);
  }

  get(id: string): ActiveRun | undefined {
    return this.runs.get(id);
  }

  list(): ActiveRun[] {
    return [...this.runs.values()].sort((a, b) => a.startTime - b.startTime);
  }

  get size(): number {
    return this.runs.size;
  }

  /** Cooperative stop; the run resolves with `aborted: true`. */
  stop(id: string): void {
    const run = this.runs.get(id);
    if (!run) return;
    run.stoppedByUser = true;
    run.handle.stop("Stopped by the user.");
  }

  stopAll(): number {
    const ids = [...this.runs.keys()];
    for (const id of ids) this.stop(id);
    return ids.length;
  }
}
