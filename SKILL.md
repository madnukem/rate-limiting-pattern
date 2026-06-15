---
name: rate-limiting-pattern
description: PreToolUse hook enforcing per-category sliding-window rate limits (github / llm / mcp / default) for Bash commands. Use when an agent burns through API quota or hammers a flaky service — blocks calls that exceed the window and tells the agent how long to wait.
---

# Rate Limiting Pattern

PreToolUse hook categorizes each Bash command, tracks timestamps per
category in a state file, and blocks calls that exceed the sliding-window
limit.

## When to use

- Stay under Anthropic/OpenAI/GitHub API rate limits
- Throttle a flaky MCP server
- Stop `gh pr list` from running 30 times in 30 seconds

## Installation

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/skills/rate-limiting-pattern/hooks/rate-limit-hook.js"
          }
        ]
      }
    ]
  }
}
```

Required files at install location:

```
~/.claude/skills/rate-limiting-pattern/SKILL.md
~/.claude/skills/rate-limiting-pattern/hooks/rate-limit-hook.js
~/.claude/skills/rate-limiting-pattern/lib/rate-limit.js
```

## CLI

```bash
node hooks/rate-limit-hook.js --list    # show current counters per category
node hooks/rate-limit-hook.js --clear   # reset state
```

See `README.md` for category defaults, window/limit config, and state file format.
