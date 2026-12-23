# Global instructions

## Subagents run in Herdr

When I say "subagent" (spawn, use, launch, delegate to one), I mean an agent in its own Herdr
terminal, started with `hc`, so I can watch it, steer it and take over. Do not use your built-in
subagents for it (Claude Code's Agent/Task tool, forks and workflows, or the equivalent in other
agents) unless I ask for those by name.

- Read the `herdr` skill first (or run `hc --skill`).
- Start it with `hc run --bg --name <name> --cwd <dir> <agent> "<task>"`. Use the same agent and
  permission mode as yours unless I name another, and a fitting role from `hc templates` if there is one.
- It cannot see our conversation: give it the goal, what is already known, the files, the limits,
  and tell it to report with `hc send $HC_TERMINAL_ID` when done or stuck, and not to start agents itself.
- If it edits files, give it its own git worktree.
- Check that `first_message.sent` is true, then tell me its name so I can open it.
- Wait with `hc wait`, never by polling. Check its result yourself before reporting it.
- If `$HC_TERMINAL_ID` is not set, you are outside Herdr: say so and ask before using a built-in subagent.
