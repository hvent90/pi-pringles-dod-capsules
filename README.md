# Unpop your context - a Pringles x DoD collaboration

Agent-controlled context window management for [pi-coding-agent](https://github.com/badlogic/pi-mono).

## What it does

Gives the agent three tools to manage its own context window:

- **collapse_context_to_capsule** - collapse a range of messages into a short summary ("capsule")
- **expand_capsule_to_context** - restore a capsule's original messages back into context
- **list_capsules** - show all capsules and their current state

Capsules are reversible and persist across session reloads. They use a fold-map model that correctly handles nesting (collapsing a range that contains other capsules).

## Install

```bash
pi install git:github.com/hvent90/pi-pringles-dod-capsules
```

## How it works

Each message in the agent's context is tagged with a stable entry ID from pi's session tree (e.g. `[msg:a1b2c3]`). These IDs never change when capsules are collapsed or expanded, so the agent always has reliable references.

When the agent calls `collapse_context_to_capsule({ from: "a1b2c3", to: "d4e5f6", summary: "..." })`, all messages from `from` (inclusive) up to `to` (exclusive) are replaced with a one-line summary placeholder. The originals remain in the session tree and can be restored later.

## Example

```
Agent sees:
  [msg:abc1] User: Read config.ts and debug the auth issue
  [msg:abc2] Assistant: I'll read the file...
  [msg:abc3] Tool result: <500 lines of config.ts>
  [msg:abc4] Assistant: The issue is on line 42...
  ...

Agent calls: collapse_context_to_capsule({
  from: "abc1",
  to: "abc4",
  summary: "Read config.ts, found auth issue on line 42"
})

Next turn:
  [CAPSULE capsule-1] Read config.ts, found auth issue on line 42
  [msg:abc4] Assistant: The issue is on line 42...
  ...
```

## License

MIT
