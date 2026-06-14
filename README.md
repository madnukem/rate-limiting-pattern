# Rate Limiting Pattern for Claude Code

> PreToolUse hook enforcing per-category rate limits (github / llm / mcp / default) with sliding-window counters.

By Vassa

## The Problem

Without rate limits the agent can:

- Burn through an API quota (Anthropic, OpenAI, GitHub) in minutes
- Hit `429 Too Many Requests` mid-task and stall
- Hammer a flaky MCP server into the ground
- Loop through `gh pr list` thirty times in 30 seconds

A human would notice they're firing commands too fast. The agent should too.

## Solution

PreToolUse hook that:

1. Categorizes each Bash command (`github`, `llm`, `mcp`, or `default`)
2. Tracks call timestamps per category in a state file
3. Blocks the call if a sliding-window limit is exceeded
4. Tells the agent how long to wait before retrying

### Categories and Limits

| Category | Per-minute | Per-hour | Matched by |
|----------|-----------:|---------:|------------|
| `github` | 30 | 5000 | `gh <cmd>`, `git push/pull/fetch/clone`, `git api` |
| `llm` | 50 | 1000 | `anthropic`, `openai`, `claude ... api`, `ANTHROPIC_API`, `curl api.openai/anthropic` |
| `mcp` | 60 | 2000 | `mcp <cmd>`, `mcp-server` |
| `default` | 60 | 5000 | Anything else |

## Architecture

```
┌──────────────────────────┐
│   Claude Code             │
│   wants to run "gh pr list"│
└────────────┬─────────────┘
             │
   ┌─────────▼──────────────┐
   │  PreToolUse hook        │
   │  rate-limit-hook.js     │
   └─────────┬──────────────┘
             │
   ┌─────────▼──────────────┐
   │  categorize(command)    │
   │  → github / llm / mcp   │
   │    / default            │
   └─────────┬──────────────┘
             │
   ┌─────────▼──────────────┐
   │  loadState()            │
   │  read rate:<category>   │
   └─────────┬──────────────┘
             │
   ┌─────────▼──────────────┐
   │  Per-minute window OK?  │
   └────┬─────────────┬─────┘
        │ NO          │ YES
        ▼             ▼
   ┌────────────┐  ┌─────────▼──────────────┐
   │ exit 2     │  │  Per-hour window OK?   │
   │ "wait Ns"  │  └────┬─────────────┬─────┘
   └────────────┘       │ NO          │ YES
                        ▼             ▼
                   ┌────────────┐  ┌─────────▼──────┐
                   │ exit 2     │  │ addTimestamp   │
                   │ "wait Nm"  │  │ saveState      │
                   └────────────┘  │ exit 0         │
                                   └────────────────┘
```

## Installation

Add to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node <path-to>/rate-limiting-pattern/hooks/rate-limit-hook.js"
          }
        ]
      }
    ]
  }
}
```

Use absolute paths. Example: `node /home/user/rate-limiting-pattern/hooks/rate-limit-hook.js`

## Configuration

| Env Var | Default | Description |
|---------|---------|-------------|
| `RATE_LIMIT_STATE` | `~/.claude/rate-limit-state.json` | Path to state file |
| `RATE_LIMIT_ENABLED` | 1 | Set to `0` to disable |

## CLI Usage

```bash
# Show current rate-limit status per category
node hooks/rate-limit-hook.js --list

# Reset all rate-limit state (use after quota reset)
node hooks/rate-limit-hook.js --clear

# Help
node hooks/rate-limit-hook.js --help
```

### Sample `--list` output

```
Rate Limit Status
============================================================
  github  : 0/min (0%), 0/h (limit 30/min, 5000/h) — no recent calls
  llm     : 12/min (24%), 87/h (limit 50/min, 1000/h)
  mcp     : 0/min (0%), 0/h (limit 60/min, 2000/h) — no recent calls
  default : 4/min (6%), 23/h (limit 60/min, 5000/h)
============================================================
State file: ~/.claude/rate-limit-state.json
```

## State File

`~/.claude/rate-limit-state.json`:

```json
{
  "calls": {
    "rate:github": {
      "timestamps": [1748901234000, 1748901235000, 1748901236000]
    },
    "rate:llm": {
      "timestamps": [1748901240000]
    }
  }
}
```

- Key format: `rate:<category>`
- Timestamps older than 1 hour are pruned on every call

## When the Hook Blocks

On block, the hook exits with code 2 and prints a banner to stderr:

```
╔════════════════════════════════════════════════════════════╗
║  RATE LIMIT EXCEEDED                                   ║
╠════════════════════════════════════════════════════════════╣
║  Category: github                                        ║
║  Limit:    30 calls/min, 5000    calls/hour                 ║
║  Wait:     42.3s                                         ║
║                                                            ║
║  The agent is firing commands too fast. Step back and  ║
║  reconsider — do you really need another call now, or  ║
║  can you batch / cache / skip it?                      ║
╠════════════════════════════════════════════════════════════╣
║  Blocked: [per-minute] gh pr list                         ║
╚════════════════════════════════════════════════════════════╝
```

The banner asks the agent to step back and reconsider — not just wait and retry.

## Tests

```bash
npm test                      # all 60 tests
npm run test:unit             # 43 unit tests
npm run test:integration      # 17 integration tests
```

**Unit tests (43):**
- Categorization (github, llm, mcp, default, edge cases)
- `getLimit` fallback to default
- Sliding-window `isAllowed` (under/at/over limit, old timestamps ignored)
- `addTimestamp` immutability and pruning
- `timeUntilAllowed` math
- State load/save round-trip
- `getStateKey` format
- End-to-end: burst fills window, then slides forward

**Integration tests (17):**
- Non-Bash tools ignored
- Bash without command ignored
- Malformed/empty input handled gracefully
- First allowed call creates state
- LLM curl detected as `llm` category
- Minute-limit burst blocked with banner
- Hour-limit burst blocked (per-minute under, per-hour over)
- `RATE_LIMIT_ENABLED=0` disables hook
- Categories tracked separately
- Multiple calls accumulate
- CLI `--list`, `--clear`, `--help` all work

## Limitations

1. **Bash tool only** — does not see `Read`, `Write`, `Edit`, or MCP tool calls
2. **Static category patterns** — commands matched by regex, may need tuning
3. **File-based state** — every call reads/writes JSON on disk (acceptable volume)
4. **Per-process** — multiple concurrent Claude sessions share state but may race briefly
5. **No per-command limit** — limits are per-category, not per-exact-command

## Roadmap

- [ ] Per-command overrides via JSON config
- [ ] Memory cache layer (write-behind)
- [ ] Per-tool limits (e.g., cap `Read` separately)
- [ ] Adaptive limits based on observed 429s
- [ ] Whitelist for known-safe commands

## License

MIT
