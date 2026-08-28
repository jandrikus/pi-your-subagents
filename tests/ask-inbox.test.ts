/**
 * Routing a subagent's question to the orchestrator first: answering it,
 * escalating it, and the rule that a turn ending without an answer escalates by
 * itself rather than leaving a child blocked.
 */

import { describe, expect, it, vi } from "vitest";

import { normalizeAskRoute, parseAgentConfig, DEFAULT_SETTINGS } from "../extensions/agents/config";
import { buildQuestionMessage } from "../extensions/agents/prompt";
import { AskInbox } from "../extensions/ask-inbox";
import { createTurnBoundary } from "../extensions/turn-boundary";
import type { AskEntry } from "../extensions/ask-queue";
import type { AskPayload, AskRecord } from "../extensions/runtime/ask-protocol";

const payload: AskPayload = {
  context: "Picking storage",
  questions: [
    {
      id: "db",
      label: "Storage",
      prompt: "Which database?",
      type: "select",
      options: [
        { value: "pg", label: "Postgres", description: "Relational" },
        { value: "sqlite", label: "SQLite" },
      ],
    },
    { id: "why", label: "Why", prompt: "Why that one?", type: "text", optional: true },
  ],
};

const entry = { runId: "run-1", agent: "scout", label: "Scout", payload };

function makeInbox(overrides: Partial<ConstructorParameters<typeof AskInbox>[0]> = {}) {
  const notified: Array<{ handle: string }> = [];
  const escalated: AskEntry[] = [];
  const records: AskRecord[] = [];
  const inbox = new AskInbox({
    notify: (pending) => notified.push(pending),
    escalateTo: async (e) => {
      escalated.push(e);
      return { value: JSON.stringify({ outcome: "answered", answers: [{ id: "db", labels: ["SQLite"] }] }) };
    },
    onAnswered: (record) => records.push(record),
    ...overrides,
  });
  return { inbox, notified, escalated, records };
}

/** Reads the AskResult the child would receive. */
function answerOf(response: unknown) {
  return JSON.parse((response as { value: string }).value);
}

describe("AskInbox", () => {
  it("puts the question to the orchestrator with a reference it can answer by", async () => {
    const { inbox, notified } = makeInbox();
    const { handle, response: pending } = inbox.open(entry);
    expect(handle).toBe("scout#1");

    expect(notified).toHaveLength(1);
    expect(notified[0].handle).toBe("scout#1");
    expect(inbox.size).toBe(1);

    expect(inbox.answer("scout#1", [{ id: "db", value: "pg" }, { id: "why", value: "we run one already" }])).toEqual({ ok: true });

    const result = answerOf(await pending);
    expect(result.outcome).toBe("answered");
    expect(result.answers[0]).toMatchObject({ id: "db", values: ["pg"], labels: ["Postgres"], wasCustom: false });
    expect(result.answers[1]).toMatchObject({ id: "why", values: ["we run one already"], wasCustom: true });
    expect(inbox.size).toBe(0);
  });

  it("lets an optional question go unanswered but not a required one", async () => {
    const { inbox } = makeInbox();
    const { response: pending } = inbox.open(entry);

    const refused = inbox.answer("scout#1", [{ id: "why", value: "no idea" }]);
    expect(refused).toMatchObject({ error: expect.stringContaining('"db"') });
    expect(inbox.size).toBe(1); // still waiting, not consumed by a bad call

    inbox.answer("scout#1", [{ id: "db", value: "sqlite" }]);
    const result = answerOf(await pending);
    expect(result.answers[1]).toMatchObject({ id: "why", skipped: true });
  });

  it("reads a yes/no answer whether it comes back as a word or a boolean", async () => {
    const confirm: AskPayload = { questions: [{ id: "go", prompt: "Ship it?", type: "confirm" }] };
    for (const [given, expected] of [["yes", "true"], ["true", "true"], ["no", "false"], ["nope", "false"]]) {
      const { inbox } = makeInbox();
      const { response: pending } = inbox.open({ ...entry, payload: confirm });
      inbox.answer("scout#1", [{ id: "go", value: given }]);
      expect(answerOf(await pending).answers[0].values).toEqual([expected]);
    }
  });

  it("hands the user the subagent's own question when escalated, not a paraphrase", async () => {
    const { inbox, escalated } = makeInbox();
    const { response: pending } = inbox.open(entry);

    expect(inbox.escalate("scout#1")).toEqual({ ok: true });
    expect(escalated).toHaveLength(1);
    expect(escalated[0].payload).toBe(payload); // verbatim, straight through
    expect(escalated[0].immediate).toBe(true);

    // And the user's answer reaches the subagent without the orchestrator relaying it.
    expect(answerOf(await pending).answers[0].labels).toEqual(["SQLite"]);
    expect(inbox.size).toBe(0);
  });

  it("escalates by itself when the orchestrator's turn ends unanswered", async () => {
    // Asked while the orchestrator was idle: the turn the question itself woke
    // is the turn it had to answer in.
    const { inbox, escalated } = makeInbox();
    const { response: pending } = inbox.open(entry);

    expect(inbox.escalateStale()).toBe(1);
    expect(escalated).toHaveLength(1);
    expect(answerOf(await pending).answers[0].labels).toEqual(["SQLite"]);
    expect(inbox.escalateStale()).toBe(0); // nothing left to escalate twice
  });

  it("does not burn the orchestrator's chance on the turn that could not have seen it", () => {
    // The foreground case, and the one that was wrong: a question asked
    // mid-turn is delivered only after that turn ends. Escalating at that first
    // ending takes the question away before the orchestrator has read it — it
    // then answers a handle that is no longer waiting.
    let inFlight = true;
    const { inbox, escalated } = makeInbox({ turnInFlight: () => inFlight });
    inbox.open(entry);

    inFlight = false;
    expect(inbox.escalateStale(), "the interrupted turn is not its chance").toBe(0);
    expect(escalated).toHaveLength(0);
    expect(inbox.size).toBe(1);

    // The next turn is the one the question was delivered into.
    expect(inbox.answer("scout#1", [{ id: "db", value: "pg" }])).toEqual({ ok: true });
  });

  it("still escalates if the orchestrator ignores the turn it was delivered into", () => {
    let inFlight = true;
    const { inbox, escalated } = makeInbox({ turnInFlight: () => inFlight });
    inbox.open(entry);

    inFlight = false;
    expect(inbox.escalateStale()).toBe(0); // the interrupted turn
    expect(inbox.escalateStale()).toBe(1); // the turn it was actually asked in
    expect(escalated).toHaveLength(1);
  });

  it("names what is actually waiting when given a bad reference", () => {
    const { inbox } = makeInbox();
    expect(inbox.answer("scout#9", [])).toMatchObject({ error: expect.stringContaining("Nothing is waiting") });
    inbox.open(entry);
    expect(inbox.answer("scout#9", [{ id: "db", value: "pg" }])).toMatchObject({
      error: expect.stringContaining("scout#1"),
    });
  });

  it("releases a question when its run ends", async () => {
    const { inbox, escalated } = makeInbox();
    const { response: pending } = inbox.open(entry);
    inbox.cancelRun("run-1");

    expect(await pending).toEqual({ cancelled: true });
    expect(escalated).toHaveLength(0);
    expect(inbox.size).toBe(0);
  });

  it("records who the subagent actually heard from", async () => {
    const { inbox, records } = makeInbox();
    inbox.open(entry);
    inbox.answer("scout#1", [{ id: "db", value: "pg" }]);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ answeredBy: "orchestrator", outcome: "answered" });
    expect(records[0].lines[0]).toMatchObject({ label: "Storage", answer: "Postgres" });
  });

  it("can hand the question over itself, with no message and no grace", () => {
    // The foreground case: the tool result carries the question, so the
    // orchestrator sees it in the turn it is already in — no message, and that
    // same turn is its one chance.
    const { inbox, notified, escalated } = makeInbox({ turnInFlight: () => true });
    inbox.open(entry, { notify: false });

    expect(notified, "the question rode in the tool result").toHaveLength(0);
    expect(inbox.escalateStale()).toBe(1);
    expect(escalated).toHaveLength(1);
  });

  it("keeps a handle per question so parallel subagents do not collide", () => {
    const { inbox, notified } = makeInbox();
    inbox.open(entry);
    inbox.open({ ...entry, runId: "run-2" });
    expect(notified.map((n) => n.handle)).toEqual(["scout#1", "scout#2"]);
    expect(inbox.list().map((p) => p.handle)).toEqual(["scout#1", "scout#2"]);
  });
});

describe("one turn, counted once", () => {
  it("collapses pi's two end events into a single boundary", () => {
    // pi fires agent_end AND agent_settled for one turn. Counting both spends
    // a question's single turn of grace on the boundary that granted it, which
    // is what took every foreground question away before the orchestrator had
    // read it.
    let ends = 0;
    const turn = createTurnBoundary(() => ends++);

    turn.started();
    expect(turn.inFlight).toBe(true);
    turn.ended();
    turn.ended();
    expect(ends, "agent_end and agent_settled are one turn ending").toBe(1);
    expect(turn.inFlight).toBe(false);

    turn.started();
    turn.ended();
    expect(ends).toBe(2);
  });

  it("ignores an ending with no turn behind it", () => {
    let ends = 0;
    const turn = createTurnBoundary(() => ends++);
    turn.ended();
    expect(ends).toBe(0);
  });

  it("survives a foreground question end to end", () => {
    // The exact sequence that was broken: ask opens mid-turn, that turn ends
    // (twice, as pi does), and the question must still be waiting.
    const { inbox, escalated } = makeInbox({ turnInFlight: () => turn.inFlight });
    const turn = createTurnBoundary(() => inbox.escalateStale());

    turn.started();
    inbox.open(entry); // the foreground tool call detaches here
    turn.ended();
    turn.ended();

    expect(escalated, "the orchestrator never saw it yet").toHaveLength(0);
    expect(inbox.size).toBe(1);

    // The turn the question was delivered into. Ignored this time.
    turn.started();
    turn.ended();
    turn.ended();
    expect(escalated).toHaveLength(1);
  });
});

describe("the message the orchestrator gets", () => {
  const message = buildQuestionMessage({
    handle: "scout#1",
    label: "Scout",
    context: payload.context,
    questions: payload.questions,
  });

  it("carries the questions, the options, and both ways out", () => {
    expect(message).toContain("scout#1");
    expect(message).toContain("[db] Which database?");
    expect(message).toContain("pg — Relational");
    expect(message).toContain("(free text, optional)");
    expect(message).toContain('answer_subagent({ ask: "scout#1"');
    expect(message).toContain("escalate: true");
    // The example is built from the real questions: a model shown `id: "..."`
    // reaches for the value it picked as the id often enough to matter.
    expect(message).toContain('{ id: "db", value: "pg" }');
    expect(message).toContain('{ id: "why", value: "your answer" }');
    expect(message).toContain("never the answer");
  });

  it("says answering itself is the default and escalation the exception", () => {
    expect(message).toMatch(/Answer it yourself when you can/);
    expect(message).toMatch(/Escalate when answering would mean inventing something/);
    // And that ignoring it is not an option that leaves the child stranded.
    expect(message).toMatch(/goes to the user by itself/);
  });
});

describe("askRoute", () => {
  const parse = (yaml: string) => parseAgentConfig(yaml, "/agents/a.yml", DEFAULT_SETTINGS);

  it("defaults to asking the orchestrator first", () => {
    expect(parse("name: a\nlabel: A\nparameters: []\ntools: [ask]\n").askRoute).toBe("orchestrator");
  });

  it("can be set to reach the user directly", () => {
    expect(parse("name: a\nlabel: A\nparameters: []\ntools: [ask]\naskRoute: user\n").askRoute).toBe("user");
  });

  it("rejects a route nobody implements", () => {
    expect(() => parse("name: a\nlabel: A\nparameters: []\naskRoute: telepathy\n")).toThrow(/askRoute/);
    expect(normalizeAskRoute("telepathy")).toBeUndefined();
  });
});
