# pi-pringles-dod-capsules

Agent-controlled context window management for [pi-coding-agent](https://github.com/badlogic/pi-mono) — a Pringles x DoD collaboration.

## What it does

Gives the agent four tools to manage its own context window:

- **collapse_context** — collapse a range of messages into a short summary ("capsule")
- **expand_context** — restore a capsule's original messages back into context
- **query_capsule** — peek at a capsule's original content without expanding it
- **list_capsules** — show all capsules and their current state

Capsules are reversible and persist across session reloads.

## Install

```bash
pi install git:github.com/hvent90/pi-pringles-dod-capsules
```

## How it works

The extension injects `[ctx:N]` index markers into the agent's context so it can reference message positions. When the agent calls `collapse_context({ from: 3, to: 12, summary: "..." })`, those messages are replaced with a one-line summary placeholder. The originals are stashed and can be restored or queried later.

## Example

```
Agent sees:
  [ctx:0] User: Read config.ts and debug the auth issue
  [ctx:1] Assistant: I'll read the file...
  [ctx:2] Tool result: <500 lines of config.ts>
  [ctx:3] Assistant: The issue is on line 42...
  ...

Agent calls: collapse_context({ from: 0, to: 2, summary: "Read config.ts, found auth issue on line 42" })

Next turn:
  [ctx:0] [CAPSULE capsule-1] Read config.ts, found auth issue on line 42
  [ctx:1] Assistant: The issue is on line 42...
  ...
```

## License

MIT
