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
# At least one of the two below is required (see System Prompt):
replaceSystemPrompt: >
  System prompt that replaces pi's generated core.
# appendSystemPrompt: >
#   ...or text appended on top of pi's core instead.
```

## System Prompt

pi builds a child's system prompt in layers: its own generated **core** (persona
+ tools list + guidelines) first, then any append, then project context files
(`CLAUDE.md`/`AGENTS.md`) and the cwd. Two YAML fields decide where an agent's
instructions sit in that stack — **at least one is required**:

| Field | pi flag | Effect |
|-------|---------|--------|
| `replaceSystemPrompt` | `--system-prompt` | **Replaces** pi's generated core. Use for specialized agents (recon, review, advice) whose own identity should fully define them — pi's generic "coding assistant" persona is noise for them. Tools still work: their schemas reach the model via the API, independent of this text. |
| `appendSystemPrompt` | `--append-system-prompt` | **Appends** on top of pi's core. Use for general-purpose workers that benefit from pi's built-in tool guidance. |

You may set both. The legacy single field `systemPrompt` is still accepted as an
alias for `appendSystemPrompt`.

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

Both tools are registered **without** a prompt snippet, so they never appear in
the system-prompt tool roster — which keeps a forked child's system prompt
byte-identical to the parent's. The parent registers the same hidden pair so the
cached tool-definition block matches too. Children learn about them from prose:
the leading user message (fork) or the appended system prompt (isolated).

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
