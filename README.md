# pi-agentic-scout

A [pi](https://pi.dev) extension that provides a cheap, read-only reconnaissance agent called **Scout**.

Before any non-trivial work, spawn Scout to map the area you're about to touch. It's fast, uses a small model with read-only tools, and catches stale assumptions — so you don't waste time going down the wrong path.

## Installation

```bash
pi install npm:pi-agentic-scout
```

This installs the extension and adds it to your settings automatically.

## Usage

Scout is automatically available after installation. Just ask your agent to scout before making changes:

```
Use scout to map the authentication module before making changes
```

```
Scout the config directory to understand how env vars are structured
```

Or with parameters directly:

| Parameter | Required | Description |
|-----------|----------|-------------|
| `target` | Yes | What to examine: a path, directory, module, or area of the project |
| `scope` | Yes | What to focus on: `'full project'` or narrow like `'API routes'` |
| `context` | No | Anything that helps orient: language, framework, your goal |

## How It Works

1. Scout spawns a **background pi process** with read-only tools (`read`, `grep`, `find`, `ls`)
2. A **live progress widget** appears above the editor showing real-time tool execution, token usage, and cost
3. When finished, a **structured report** is delivered as a follow-up message in your session

Scout uses a small model to minimize cost — run it freely before any work.

## Features

- **Read-only analysis** — Scout only reads files, greps, finds, and lists directories
- **Live progress widget** — See tool calls, token usage, context window %, and cost in real time
- **Agent control panel** — `Ctrl+Shift+1` to stop, cancel, or retry running agents
- **Auto-retry on transient errors** — Transparently retries on 429, 5xx, and network errors (up to 3 attempts with exponential backoff)
- **Customizable system prompt** — Edit via config files that survive updates
- **Activity timeout** — Detects stuck processes (2 min) and marks as "probably failed"

## Agent Control Panel

Press `Ctrl+Shift+1` to open the control panel. From there you can:

| Key | Action | Effect |
|-----|--------|--------|
| `S` | Stop | Pauses agent, keeps widget visible, no LLM feedback |
| `C` | Cancel | Kills agent, sends "canceled by user" to LLM, removes widget |
| `R` | Retry | Restarts agent fresh, reuses same widget |
| `A` | Stop All | Stops all running agents |
| `Esc` | Close | Closes the control panel |

## Configuration

### Settings

Extension settings live in `settings.json`:

- **Global**: `~/.pi/config/pi-agentic-scout/settings.json`

```json
{
  "model": "xiaomi-token-plan-ams/mimo-v2.5",
  "keybinding": 1
}
```

| Setting | Default | Description |
|---------|---------|-------------|
| `model` | *(empty)* | Model to use (empty = pi's default) |
| `keybinding` | `1` | Number key for control panel (`Ctrl+Shift+N`) |

### System Prompt Customization

Three files in the config directory let you customize Scout's behavior:

| File | Purpose | Survives Updates |
|------|---------|------------------|
| `prepend-system-prompt.md` | Added before the default prompt | ✅ |
| `append-system-prompt.md` | Added after the default prompt | ✅ |
| `replace-system-prompt.md` | Replaces the default prompt entirely | ✅ |

Lines starting with `#` are treated as comments and ignored.

**Priority**: If `replace-system-prompt.md` has non-comment content, it is used entirely. Otherwise, prepend + default + append are combined.

## Security

- Scout is **read-only** by design — it cannot modify files or execute code
- It only has access to: `read`, `grep`, `find`, `ls`
- Uses `--no-skills` to prevent skill interference
- Runs with `--no-session` so it doesn't persist state

## License

Apache-2.0
