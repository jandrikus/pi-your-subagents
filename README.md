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
- **Submit nudge** — an agent that stops without submitting is asked once (budgeted) to deliver its result properly
- **Cooperative stop** — `abort` + closed stdin lets a child flush its session and exit cleanly; signals are only an escalation path
- **Authoritative usage** — tokens, cost and real context-window occupancy come from the child's own `get_session_stats`
- **Transient errors** — handled by pi's built-in auto-retry inside the child and surfaced live in the widget
- **Watchdogs** — per-agent idle timeout (default 10 min) and an optional hard wall-clock limit
- **Control panel** — `Ctrl+Shift+1` to inspect running agents, stop one or stop all

## Why RPC mode

The child speaks pi's RPC protocol (`docs/rpc.md` in `@earendil-works/pi-coding-agent`) — a persistent process taking JSON commands on stdin and streaming events on stdout — rather than a one-shot `--mode json -p` run:

| | one-shot JSON | RPC |
|---|---|---|
| Task delivery | argv message (temp file past ~8 KB) | `prompt` command, any size |
| Stopping a finished agent | SIGTERM/SIGKILL | `abort` + stdin close, exit 0 |
| Usage / context window | scraped from the event stream | `get_session_stats`, `get_state` |
| Transient provider errors | respawn the whole child from the parent | pi's own auto-retry, reported as events |
| Agent that forgets `submit` | lost, fall back to trailing prose | ask it to submit and continue the session |
| Child extension opening a dialog | hangs until the activity timeout | declined immediately by the client |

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
model: ""            # empty = use the parent's current model
extensions: []       # extra extensions to load in the child
enabled: true        # false = discovered but not registered
fork: false          # default for the `fork` arg (see Execution Modes)
background: false    # default for the `background` arg (see Execution Modes)
thinking: ""         # off, minimal, low, medium, high, xhigh, max; "" = inherit the parent's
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
  "idleTimeoutMs": 600000
}
```

| Setting | Default | Description |
|---------|---------|-------------|
| `keybinding` | `1` | Number key for the control panel (`Ctrl+Shift+N`) |
| `submitNudges` | `1` | Default nudge budget for agents that do not set one |
| `idleTimeoutMs` | `600000` | Default idle timeout for agents that do not set one |

## Architecture

```
extensions/
  index.ts              wiring: guard mode vs parent mode, registration, shortcuts
  registry.ts           in-flight runs, shared with the control panel
  subagent-child.ts     tiny extension loaded inside isolated children
  agents/
    config.ts           YAML schema, validation, discovery, settings
    prompt.ts           every piece of prose shown to a parent or a child
  runtime/
    rpc-client.ts       JSONL framing, commands/responses, graceful shutdown
    args.ts             pi binary resolution and CLI arguments
    run-state.ts        event stream → run state (pure reducer)
    runner.ts           one run, start to finish
    fork-source.ts      what a forked child forks from
    summary.ts          the report handed back to the orchestrator
    feedback-store.ts   persisted feedback runs
    types.ts            run state, usage, result, observer
  tools/
    agent-tool.ts       one agent definition → one LLM-callable tool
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
