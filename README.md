# pi-your-subagents

A [pi](https://pi.dev) extension that provides configurable, user-extensible subagents using agent definitions from the [Awesome Agents Library](https://github.com/jandrikus/awesome-agents-library).

## Agent Sources

Agents are defined as `.yml` files in two locations:

| Location | Path | Purpose |
|----------|------|---------|
| Global | `~/.pi/agents/` | Default agents sync here on first run, user can customize |
| Local | `.pi/agents/` | Project-specific overrides (takes precedence) |

Local agents take precedence over global agents with the same name. Each `.yml` file contains the full agent definition: name, label, tools, system prompt, parameters, etc.

Agent definitions are loaded from the [Awesome Agents Library](https://github.com/jandrikus/awesome-agents-library). To add agents, copy `.yml` files from the library into `~/.pi/agents/` (global) or `.pi/agents/` (per-project).

## Features

- **Subagents as child processes** — Each agent runs as a `pi` child process with live TUI progress widgets
- **Foreground or background** — Subagents return their result inline by default; opt into detached background execution per call or per agent
- **Fork the parent** — Optionally fork the parent conversation so the subagent inherits full context and the provider's prompt cache stays warm
- **`submit` / `feedback`** — Two tools every subagent always has, on top of its allowlist: deliver a clean final result, and flag walls/missing capabilities (persisted for inspection)
- **Local precedence** — `.pi/agents/agent.yml` overrides `~/.pi/agents/agent.yml`
- **Agent control panel** — `Ctrl+Shift+1` to stop, cancel, or view running agents
- **Activity timeout** — Detects stuck processes (10 min) and marks as failed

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
model: ""            # empty = use parent model
extensions: []       # empty = no extensions
fork: false          # default for the `fork` arg (see Execution Modes)
background: false    # default for the `background` arg (see Execution Modes)
taskTemplate: "Do X: {param1}"
parameters:
  - name: param1
    description: "What param1 means"
    required: true
systemPrompt: >
  System prompt for the agent when spawned.
```

## Execution Modes

Every agent tool exposes two reserved boolean arguments. The parent LLM can set
them per call; the value falls back to the agent's YAML default (`fork` /
`background`, both `false`) when omitted.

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
  full history as context so it understands the task far better. The task arrives
  as a trailing user message.

How fork preserves the prompt cache: the child reproduces the parent's exact
system prompt (same model, tools, skills, and extensions), so the provider can
reuse the cached prefix. The agent's specialization therefore rides in the
**leading user message** (system prompt + task) rather than in
`--append-system-prompt`. The agent's `tools` list is still **enforced** — not
via flags that would change the system prompt, but by an in-process guard that
blocks any tool outside the allowlist (and blocks nested subagent spawns). A
parsable notice is included so the model knows its real toolset:

```text
‹pi-subagent role="my-agent"›
allowed-tools: read, grep
‹/pi-subagent›
```

When the parent session has no file on disk (ephemeral), the in-memory branch is
serialized to a temporary session and used as the fork source; the forked child
then also stays ephemeral. Otherwise the forked session is persisted alongside
the parent and is browsable via `/resume`.

## Reporting back: `submit` & `feedback`

Beyond its declared `tools`, every subagent is always given two extra tools — in
both isolated and forked runs, independent of the allowlist:

### `submit(text)`

Delivers the subagent's **final result** as a tool call rather than as trailing
prose. The parent captures it from the child's event stream, uses it as the
authoritative tool result returned to the orchestrator, and stops the child as
soon as it arrives (saving tokens). If a subagent never calls `submit`, the
parent falls back to its last assistant message.

### `feedback(text)`

For when the subagent hits a **wall** — missing context, a tool it needed but
lacked, an ambiguous or impossible task. The parent:

- surfaces the feedback to the orchestrator in the run summary, and
- persists the whole run for you to inspect, under
  `~/.pi/agents/feedback/<timestamp>-<agent>-<id>/`:

  | File | Contents |
  |------|----------|
  | `feedback.md` | The feedback text + a header (agent, model, task, exit, duration) |
  | `session.jsonl` | The subagent's reconstructed transcript |
  | `meta.json` | Run metadata (role, model, cwd, usage, exit code, timestamp) |

This makes it easy to see how your subagents actually behave and what they need.

Both tools are registered **without** a prompt snippet, so they never appear in
the system-prompt tool roster — which keeps a forked child's system prompt
byte-identical to the parent's. The parent registers the same hidden pair so the
cached tool-definition block matches too, preserving fork-mode prompt-cache
parity. Forked children are told about the tools via the leading user message;
isolated children via their appended system prompt.

## Installation

```bash
pi install npm:pi-your-subagents
```

## Configuration

Extension settings live in `~/.pi/config/pi-your-subagents/settings.json`:

```json
{
  "keybinding": 1
}
```

| Setting | Default | Description |
|---------|---------|-------------|
| `keybinding` | `1` | Number key for control panel (`Ctrl+Shift+N`) |

## License

Apache-2.0
