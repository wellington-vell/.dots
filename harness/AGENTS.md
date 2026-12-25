# Global instructions

I work in Herdr: start every subagent, helper, server or watcher in its own terminal with `hc run --bg` (manual: `hc --skill`), never with your built-in subagents or background tasks. Give one that edits files its own git worktree. Reading a web page can stay built in.

Unless I name an agent, use the one with the most to spare before its limits reset, never one with a limit under 15%, and tell me the numbers. For each limit, divide the percent left by the share of its window (5 h, 7 days, a month) still to go; an agent's lowest result counts, and the highest agent wins, so quota about to reset is used first. Limits and resets: `autopilot limits` for `claude "<task>"` and `grok "<task>"` (ignore its `→`), `agy usage --json | jq -r .response` for `agy --model gemini-4-neon-high -i "<task>"` and `agy --model claude-opus-5-5-high -i "<task>"`.
