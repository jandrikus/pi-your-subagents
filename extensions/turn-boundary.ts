/**
 * One turn of the orchestrator, out of pi's three events for it.
 *
 * `agent_end` and `agent_settled` both fire at the end of a single turn, and
 * either may be the one that arrives — older pi versions have no
 * `agent_settled` at all. Anything counting turns has to collapse them, or it
 * counts one turn as two.
 *
 * That is not a cosmetic difference. A subagent's question gets exactly one
 * turn of the orchestrator's attention before it escalates to the user;
 * double-counting spent that turn on the boundary that granted it, and every
 * foreground question was taken away before the orchestrator had read it.
 */
export interface TurnBoundary {
  /** pi's `agent_start`. */
  started(): void;
  /** pi's `agent_end` or `agent_settled`; runs the callback once per turn. */
  ended(): void;
  /** True between a start and its end. */
  readonly inFlight: boolean;
}

export function createTurnBoundary(onTurnEnd: () => void): TurnBoundary {
  let inFlight = false;
  return {
    started() {
      inFlight = true;
    },
    ended() {
      if (!inFlight) return; // the second event for a turn already counted
      inFlight = false;
      onTurnEnd();
    },
    get inFlight() {
      return inFlight;
    },
  };
}
