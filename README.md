# pi-your-subagents

A [pi](https://pi.dev) extension that provides configurable, user-extensible subagents using agent definitions from the [Awesome Agents Library](https://github.com/jandrikus/awesome-agents-library).

Each agent is a `.yml` file. The extension turns it into an LLM-callable tool that runs a real `pi` child process over pi's **RPC protocol**, with a live progress widget, a control panel, and a structured report handed back to the orchestrator.

## Agent Sources

| Location | Path | Purpose |
|----------|------|---------|
| Global | `~/.pi/agents/` | Agents available in every project |
| Local | `.pi/agents/` | Project-specific agents (take precedence) |

Local agents override global agents with the same name — including `enabled: false`, which is how a project switches a global agent off. A file that fails to parse is not silently dropped: it is listed, with the reason, in the control panel.

## Features

- **Subagents as child processes** — each agent runs as a `pi --mode rpc` child with a live TUI progress widget
- **Foreground or background** — results inline by default; opt into detached execution per call or per agent
- **Fork the parent** — optionally fork the parent conversation so the subagent inherits full context and the provider's prompt cache stays warm
- **`submit` / `feedback`** — two tools every subagent always has: deliver a clean final result, and flag walls or missing capabilities (persisted for inspection)
- **`ask`** — an opt-in tool that lets a subagent ask a real question mid-run: the orchestrator answers what it can from context, and escalates the rest to you
- **Submit nudge** — an agent that stops without submitting is asked once (budgeted) to deliver its result properly
- **Cooperative stop** — `abort` + closed stdin lets a child flush its session and exit cleanly; signals are only an escalation path
- **Traceable** — every subagent keeps its own transcript next to the orchestrator's sessions
- **Authoritative usage** — tokens, cost and real context-window occupancy come from the child's own `get_session_stats`
- **Transient errors** — handled by pi's built-in auto-retry inside the child and surfaced live in the widget
- **Watchdogs** — per-agent idle timeout (default 10 min) and an optional hard wall-clock limit
- **Control panel** — `Ctrl+Shift+1` to inspect running agents, answer a waiting question, stop one run or stop all

## Why RPC mode

The child speaks pi's RPC protocol (`docs/rpc.md` in `@earendil-works/pi-coding-agent`) — a persistent process taking JSON commands on stdin and streaming events on stdout — rather than a one-shot `--mode json -p` run:

| | one-shot JSON | RPC |
|---|---|---|
| Task delivery | argv message (temp file past ~8 KB) | `prompt` command, any size |
| Stopping a finished agent | SIGTERM/SIGKILL | `abort` + stdin close, exit 0 |
| Usage / context window | scraped from the event stream | `get_session_stats`, `get_state` |
| Transient provider errors | respawn the whole child from the parent | pi's own auto-retry, reported as events |
| Agent that forgets `submit` | lost, fall back to trailing prose | ask it to submit and continue the session |
| Child extension opening a dialog | hangs until the activity timeout | answered by the client — this is what carries `ask` |

## Agent YAML Format

```yaml
name: my-agent
label: My Agent
promptSnippet: One-line description for the parent LLM
promptGuidelines:
  - "When to use this agent..."
tools:
  - read
  - grep
  - ask              # optional: let it ask you a question mid-run (see below)
model: ""            # empty = use the parent's current model
extensions: []       # extra extensions to load in the child
enabled: true        # false = discovered but not registered
fork: false          # default for the `fork` arg (see Execution Modes)
background: false    # default for the `background` arg (see Execution Modes)
thinking: ""         # off, minimal, low, medium, high, xhigh, max; "" = inherit the parent's
askRoute: orchestrator # who answers this agent's questions first (see below)
includeParentAppendSystemPrompt: true  # forward the parent's append (see System Prompt)
submitNudges: 1      # how often to ask for `submit` before giving up (0 = never)
idleTimeoutMs: 600000  # stop the run after this much silence from the child
timeoutMs: 0         # hard wall-clock limit for the run; 0 = none
taskTemplate: "Do X: {param1}"
parameters:
  - name: param1
    description: "What param1 means"
    required: true
# Both optional (see System Prompt):
identity: >
  Replaces pi's opening identity paragraph. Its tool roster and guidelines stay.
# appendSystemPrompt: >
#   ...text appended after pi's core.
# piDocs: false      # keep pi's documentation block (~305 tokens); off by default
```

## System Prompt

pi builds a child's system prompt in layers: an opening **identity** paragraph,
the **tool roster** (one line per tool that has a snippet), **guidelines**, its
own **documentation block**, then any append, then project context files
(`CLAUDE.md`/`AGENTS.md`), skills and the cwd.

| Field | Effect |
|-------|--------|
| `identity` | Replaces **only** the opening identity paragraph. Everything pi derives — roster, guidelines, skills, context, cwd — stays. Empty (default) keeps pi's own "expert coding assistant" persona. |
| `appendSystemPrompt` | Appended after pi's core. Use for instructions that supplement rather than redefine. |
| `piDocs` | Keeps pi's documentation block (~305 tokens, three-quarters of the default prompt). **Off by default**: set it `true` only for an agent that works on pi itself. |

Both are optional; an agent may set neither and run as plain pi.

`identity` is not applied with pi's `--system-prompt` flag. That flag makes pi
return early from prompt construction, discarding the tool roster and the
guidelines section entirely — which is why it was replaced. Instead the child
extension rewrites the assembled prompt in `before_agent_start`
(`applyChildSystemPrompt`), swapping the first paragraph and optionally cutting
the docs block, so every derived section survives. Isolated children only:
a forked child's prompt must stay byte-identical to the parent's for the
provider's cache to hit.

> **Removed:** `replaceSystemPrompt` (rename to `identity`) and the legacy
> `systemPrompt` alias (rename to `appendSystemPrompt`). Agents still setting
> either fail to load with a message naming the replacement, rather than
> silently losing their instructions.

### Inheriting the parent's append

`includeParentAppendSystemPrompt` (default **`true`**) forwards the parent agent's
own `--append-system-prompt` into the child, so a subagent picks up the same
operating instructions the parent runs with. Set it `false` to isolate the child
from the parent's append. Project context files like `CLAUDE.md` load into the
child automatically either way.

This applies to **isolated** runs. In **fork** mode the child already inherits the
parent's entire prompt prefix verbatim, so the setting is moot.

## Execution Modes

Every agent tool exposes two reserved boolean arguments plus one string argument.
The parent LLM can set them per call; each falls back to the agent's YAML default.

### `background`

- **`false` (default)** — the tool call blocks and returns the subagent's result
  inline, in the same turn. Best when the parent needs the answer to continue.
- **`true`** — the subagent runs detached; the tool returns immediately and the
  result is delivered as a follow-up in a later turn. Best for fire-and-forget
  work or spawning several subagents in parallel.

### `fork`

- **`false` (default)** — the subagent runs **isolated**: an ephemeral `pi`
  child with only its system prompt and the assembled task. No parent context.
- **`true`** — the subagent **forks the parent conversation**, inheriting the
  full history as context. The task arrives as a trailing user message.

How fork preserves the prompt cache: the child reproduces the parent's exact
system prompt (same model, tools, skills, and extensions), so the provider can
reuse the cached prefix. The agent's specialization therefore rides in the
**leading user message** rather than in `--append-system-prompt`. The agent's
`tools` list is still **enforced** — not via flags that would change the system
prompt, but by an in-process guard that blocks any tool outside the allowlist
(and blocks nested subagent spawns). A parsable notice tells the model its real
toolset:

```text
‹pi-subagent role="my-agent"›
allowed-tools: read, grep
‹/pi-subagent›
```

When the parent session has no file on disk (ephemeral), its in-memory branch is
serialized to a temporary session used as the fork source, and the child's own
session is written to that temporary directory instead of the project's session
store. Otherwise the forked session is persisted alongside the parent and is
browsable via `/resume`.

### `thinking`

The reasoning level for the run — `off`, `minimal`, `low`, `medium`, `high`,
`xhigh`, or `max`. An empty value (default) inherits the parent's current level.
Raise it for hard analysis, lower it for quick recon or to save tokens.

## Subagent transcripts

An isolated subagent keeps its own session, written to a `subagents/` folder beside the orchestrator's own sessions. The path is reported on the expanded tool result and background report (`Transcript: …`), and comes from the child itself rather than being guessed, so it is the file that was actually written.

pi's session discovery reads `*.jsonl` from one directory and does not recurse, so these stay out of `/resume` and out of `--continue` while remaining exactly where you would look for the children of a given run. A parent with no session of its own (print mode, an ephemeral SDK session) leaves its children ephemeral too. Forked children are unaffected — they already persist alongside the session they forked.

## Reporting back: `submit` & `feedback`

Beyond its declared `tools`, every subagent is always given two extra tools — in
both isolated and forked runs, independent of the allowlist:

### `submit(text)`

Delivers the subagent's **final result**. The parent captures it from the child's
event stream, uses it as the authoritative tool result, and stops the child's
turn the moment it lands — no extra LLM call. If a subagent stops without
submitting, the parent asks it once (`submitNudges`) to submit; if it still does
not, the last assistant message is used and the report says so.

### `feedback(text)`

For when the subagent hits a **wall** — missing context, a tool it needed but
lacked, an ambiguous or impossible task. The parent:

- surfaces the feedback at the top of the run summary, and
- persists the whole run under `~/.pi/agents/feedback/<timestamp>-<agent>-<id>/`:

  | File | Contents |
  |------|----------|
  | `feedback.md` | The feedback text + a header (agent, model, task, exit, duration) |
  | `session.jsonl` | The subagent's reconstructed transcript |
  | `meta.json` | Run metadata (role, model, cwd, usage, exit code, timestamp) |

How a child learns about these two depends on what its run mode leaves open:

| Registered by | Mode | Roster + guidelines? | Contract delivered via |
|---|---|---|---|
| `subagent-child.ts` | isolated | **yes** (`visible: true`) | pi's own "Available tools" and "Guidelines" sections |
| `index.ts` | parent, forked child | no | the fork's leading user message (`REPORTING_CONTRACT`) |

Forked children and the parent register them **without** a prompt snippet, so
they stay out of the system-prompt roster. That is what keeps a forked child's
prompt byte-identical to the parent's, and what stops the parent being told to
"deliver your final result to the orchestrator" when it has no orchestrator.
Both modes register identical names and schemas, so the cached tool-definition
block matches across a fork either way.

The snippet and rule text has a single definition (`SUBMIT_SNIPPET`,
`SUBMIT_RULES`, `FEEDBACK_SNIPPET`, `FEEDBACK_RULES` in `agents/prompt.ts`) that
is rendered into whichever channel applies, so the two can never drift apart.
Making the isolated path possible is what `identity` bought: before it, an
isolated child had no roster and no guidelines section at all.

## Asking you a question

A subagent that hits an ambiguous requirement can either guess or stop. Give it `ask` and it gets a third option: put the question in front of you and wait.

```yaml
name: implementer
label: Implementer
tools: [read, edit, ask]
```

That is the whole setup. Listing `ask` also loads the extension that backs it into the child (`askExtension`, default `npm:pi-ask-questions`) — you do not add it to `extensions` yourself.

### Who answers

By default the question goes to the **orchestrator first**, not to you. Most of what a subagent gets stuck on, the orchestrator already knows: it holds your original request and every decision made since, while the child was started with a task and nothing else. It answers with `answer_subagent`, or escalates.

```yaml
askRoute: orchestrator   # default — the parent answers, and escalates what is yours
askRoute: user           # skip the parent, always ask you
```

Escalation is not a relay. `answer_subagent({ ask, escalate: true })` hands **the subagent's own question**, unchanged, to your overlay, and your answer goes straight back to the subagent — the orchestrator never paraphrases it in either direction.

If the orchestrator's turn ends with a question still unanswered, it escalates to you by itself. A parent that ignores the message, or fails mid-turn, can never strand a subagent.

**Whether the orchestrator escalates the right things is a property of the model running it, not of this extension.** On a genuinely open question — one with no answer in the conversation or the code — a small model will often answer anyway rather than escalate, and it is not consistent about which it does. If an agent asks questions that are always the user's to answer, set `askRoute: user` and take the orchestrator out of the loop rather than relying on its judgement.

### How it works

The child has a UI context but no terminal of its own: in RPC mode `ctx.ui.input()` is a real blocking round-trip to whoever spawned it. pi-ask-questions packs the entire ask into one such request, we unpack it, render it with **the same overlay you get for your own questions** — tabs, notes, review step — and send the answer back down. The subagent receives it as its tool result and carries on.

| Where it was called | What happens |
|---|---|
| **Foreground run** | With `askRoute: user`, the overlay opens right away — nothing is interrupted, since the orchestrator is already blocked on that tool call. With `askRoute: orchestrator`, see **A foreground run that asks detaches** below. |
| **Background run** | The question is parked and the widget and status bar show it waiting. It opens at the next quiet moment — usually immediately, since a background run outlives the turn that started it — or on demand from the control panel (`Q`). |

Questions queue and are shown one at a time, oldest first, however many subagents are running.

### A foreground run that asks detaches

An orchestrator cannot start a turn while one of its own tool calls is open. So a foreground subagent whose question is routed to the orchestrator would deadlock: the child waits for the parent, the parent waits for the child.

The first question therefore **detaches the run**, and the question comes back as the tool call's own result. The orchestrator gets its turn back with the question already in hand, answers it in that same turn, and the subagent's report is delivered later as a message, exactly like a background run's. A foreground run that never asks is unaffected and still returns its report inline.

The question rides in the result rather than following as a separate message because the result is the orchestrator's very next input: a message would arrive after it had already acted. A model told to answer a question it has not been given will escalate it blind, which spends your attention on a decision the orchestrator could have made.

Every question and its answer — including who answered it, the orchestrator or you — is written into the orchestrator's session as a `subagent-ask` entry and rendered in the transcript, so the decision is still there in the scrollback and in the session file afterwards. It is an **entry**, not a message: it does not enter the LLM's context. The subagent already carries the answer into its own report, so putting it in the prompt too would pay tokens to say the same thing twice.

The subagent stays blocked the entire time, which is the point: **its watchdogs are held open while a question is outstanding**. An unanswered question does not count as silence for the idle timeout, and time you spend answering does not count against `timeoutMs`. Take as long as you like.

Dismissing the overlay answers `cancelled`, which the subagent's own guidelines tell it to read as permission to proceed on its own judgement and say what it assumed. The same happens if pi-ask-questions is not installed at all, or if the run is stopped while a question is still queued — a stopped child is always released rather than left blocked.

Only questions from `ask` are honoured. Any other dialog a child extension opens is still declined immediately, as it always was, so a stray `ctx.ui.select()` cannot wedge a run.

### Not with `fork`

`ask` and `fork: true` are refused together, at load, with an error naming the reason. Registering the tool adds its snippet and guidelines to the child's system prompt, and a forked child's prompt must stay byte-identical to the parent's or the provider's cache misses — a failure with no visible symptom. An ask-capable agent is not offered the `fork` argument either, so it cannot be forked per call.

## Installation

```bash
pi install npm:pi-your-subagents
```

## Configuration

Extension settings live in `~/.pi/config/pi-your-subagents/settings.json`:

```json
{
  "keybinding": 1,
  "submitNudges": 1,
  "idleTimeoutMs": 600000,
  "askExtension": "npm:pi-ask-questions",
  "askRoute": "orchestrator"
}
```

| Setting | Default | Description |
|---------|---------|-------------|
| `keybinding` | `1` | Number key for the control panel (`Ctrl+Shift+N`) |
| `submitNudges` | `1` | Default nudge budget for agents that do not set one |
| `idleTimeoutMs` | `600000` | Default idle timeout for agents that do not set one |
| `askExtension` | `npm:pi-ask-questions` | Extension loaded into a child that lists the `ask` tool. Point it at a local checkout to develop against one |
| `askRoute` | `orchestrator` | Default `askRoute` for agents that do not set one |

## Architecture

```
extensions/
  index.ts              wiring: guard mode vs parent mode, registration, shortcuts
  registry.ts           in-flight runs, shared with the control panel
  subagent-child.ts     tiny extension loaded inside isolated children
  agents/
    config.ts           YAML schema, validation, discovery, settings
    prompt.ts           every piece of prose shown to a parent or a child
  ask-inbox.ts          questions the orchestrator answers, and escalation
  ask-queue.ts          questions for the user, shown one at a time
  runtime/
    ask-protocol.ts     the parent's half of the ask tunnel
    rpc-client.ts       JSONL framing, commands/responses, dialogs, graceful shutdown
    args.ts             pi binary resolution and CLI arguments
    run-state.ts        event stream → run state (pure reducer)
    runner.ts           one run, start to finish
    fork-source.ts      what a forked child forks from
    summary.ts          the report handed back to the orchestrator
    feedback-store.ts   persisted feedback runs
    types.ts            run state, usage, result, observer
  tools/
    agent-tool.ts       one agent definition → one LLM-callable tool
    answer-tool.ts      answer_subagent: the orchestrator's reply
    reporting-tools.ts  submit / feedback
  ui/
    widget.ts           live progress widget (a pure view over run state)
    renderers.ts        tool call / result / background message rendering
    control-panel.ts    Ctrl+Shift+N overlay
  util/                 formatting, text, throttle
```

The runner has no TUI knowledge — it reports through a `RunObserver`, which the
tool layer implements with the widget. That is what lets the whole run pipeline
be tested headlessly against a stand-in RPC child (`tests/runner.test.ts`).

## Development

```bash
bun install
bun run typecheck
bun test          # vitest: pure units, a fake RPC child, and two live-model tests
```

## License

Apache-2.0
