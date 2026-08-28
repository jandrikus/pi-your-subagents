/**
 * Can a model actually use a tool it was never told about in its system prompt?
 *
 * `answer_subagent` is registered without a `promptSnippet`, so it never appears
 * in the "Available tools" roster — that is what keeps a forked child's system
 * prompt byte-identical to its parent's. Its schema still reaches the provider
 * like any other tool's, and the contract (which question, which ids, what
 * escalating means) arrives in the question message itself.
 *
 * That reasoning is only worth as much as the model's ability to act on it, and
 * no static check can tell us. So: give a live model the real question message
 * and nothing else, and see what it calls.
 *
 * The two behavioural tests carry `retry`. A small model told exactly what to do
 * still occasionally does the other thing, and one such turn is not evidence the
 * contract is broken — three in a row is.
 *
 * Model: deepseek/deepseek-v4-flash-vision-exp
 */

import { describe, expect, it } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import * as path from "node:path";

import { buildQuestionMessage } from "../extensions/agents/prompt";
import { ANSWER_TOOL_NAME } from "../extensions/tools/answer-tool";
import { CALLS } from "./fixtures/answer-tool-only";

const TEST_MODEL_PROVIDER = "deepseek";
const TEST_MODEL_ID = "deepseek-v4-flash-vision-exp";

const questions = [
  {
    id: "db",
    prompt: "Which database should we use?",
    type: "select",
    options: [
      { value: "postgres", label: "Postgres", description: "Relational, strong constraints" },
      { value: "sqlite", label: "SQLite", description: "Zero setup, single file" },
    ],
  },
];

type Call = { handle: string; answers?: Array<{ id: string; value?: string }>; escalate?: boolean };

async function session() {
  const runtime = await ModelRuntime.create();
  const available = await runtime.getAvailable(TEST_MODEL_PROVIDER);
  const model = available.find((m) => m.id === TEST_MODEL_ID);
  if (!model) return undefined;

  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    additionalExtensionPaths: [path.resolve(__dirname, "fixtures", "answer-tool-only.ts")],
  });
  await loader.reload();

  // Clear in place, never delete: the fixture module is loaded once and its
  // factory closes over the array it published, so a fresh global would leave
  // the tool writing somewhere nothing reads.
  calls().length = 0;
  const { session } = await createAgentSession({
    model,
    thinkingLevel: "off",
    modelRuntime: runtime,
    resourceLoader: loader,
    tools: [ANSWER_TOOL_NAME],
  });
  return session;
}

function calls(): Call[] {
  return ((globalThis as Record<symbol, unknown>)[CALLS] as Call[] | undefined) ?? [];
}

describe("a tool the model was told about in a message, not in its prompt", () => {
  it("is not in the system prompt roster, but is in the tools the provider gets", async (ctx) => {
    const agent = await session();
    if (!agent) ctx.skip(`Model ${TEST_MODEL_PROVIDER}/${TEST_MODEL_ID} is not available.`);

    // The roster line is what `promptSnippet` controls, and we deliberately
    // have none. The schema is separate and always sent.
    expect(agent!.systemPrompt).not.toContain(ANSWER_TOOL_NAME);
    expect(agent!.getActiveToolNames()).toContain(ANSWER_TOOL_NAME);
    const definition = agent!.getAllTools().find((t) => t.name === ANSWER_TOOL_NAME);
    expect(definition?.description).toContain("subagent");
    expect(Object.keys((definition?.parameters as any).properties)).toEqual(
      expect.arrayContaining(["ask", "answers", "escalate"]),
    );

    agent!.dispose();
  }, 120_000);

  it("gets called, with the right reference and option value", { timeout: 300_000, retry: 2 }, async (ctx) => {
    const agent = await session();
    if (!agent) ctx.skip(`Model ${TEST_MODEL_PROVIDER}/${TEST_MODEL_ID} is not available.`);

    await agent!.prompt(
      "You are building an internal reporting service on a Postgres cluster the team already runs.\n\n" +
        buildQuestionMessage({ handle: "scout#1", label: "Scout", questions }),
    );

    const made = calls();
    expect(made.length, "the model never called the tool it was told about").toBeGreaterThan(0);
    expect(made[0].handle).toBe("scout#1");
    // It had the context to answer this one itself, so it should not have
    // spent the user's attention on it.
    expect(made[0].escalate).toBeUndefined();
    expect(made[0].answers?.[0]).toMatchObject({ id: "db", value: "postgres" });

    agent!.dispose();
  });

  it("can escalate, and passes the escalation through cleanly", { timeout: 300_000, retry: 2 }, async (ctx) => {
    const agent = await session();
    if (!agent) ctx.skip(`Model ${TEST_MODEL_PROVIDER}/${TEST_MODEL_ID} is not available.`);

    // Told to escalate rather than left to judge it. Whether a given model
    // decides correctly on its own is a property of that model, and a small one
    // will answer a genuinely open question as readily as escalate it — see the
    // note in the README. What must hold is that when it does escalate, the
    // call is well formed and reaches the inbox.
    await agent!.prompt(
      "This decision belongs to the user and you must not make it for them.\n\n" +
        buildQuestionMessage({
          handle: "scout#2",
          label: "Scout",
          questions: [
            { id: "db", prompt: "Which database do you prefer for this project?", type: "select", options: questions[0].options },
          ],
        }),
    );

    const made = calls();
    expect(made.length).toBeGreaterThan(0);
    expect(made[0].handle).toBe("scout#2");
    expect(made[0].escalate).toBe(true);
    expect(made[0].answers, "escalating and answering at once is refused").toBeUndefined();

    agent!.dispose();
  });
});
