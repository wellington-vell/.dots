---
name: gh-cache
description: >-
  Query the local SQLite + FTS5 cache of GitHub Issues, PRs, comments, and
  cross-references (`gh-cache`) before hitting GitHub's API with `gh`. Use for
  searching issues/PRs (accent-insensitive PT-BR full-text search across titles,
  bodies, and closing comments), verifying issue numbers (`#2045`), inspecting
  sub-issues/epics/references, or pulling repository insights without burning
  GitHub API rate limits or context tokens.
---

# gh-cache: Local SQLite + FTS5 GitHub Cache

Herdr keeps a local WAL-mode SQLite + FTS5 mirror of every open space's GitHub
repository in `~/.cache/herdr-gh/<owner>__<repo>.sqlite`. Prefer `gh-cache` for
all read/search/lookup operations instead of `gh issue list`, `gh pr list`, or
`gh search`.

If `gh-cache` is not yet in `PATH`, invoke `python3 ~/.config/herdr-app/tools/gh-cache.py`
with the exact same arguments.

## When to use `gh-cache` vs live `gh`

- **Use `gh-cache`** for:
  - Searching issues/PRs by keyword, label, author, state, or closing comments
  - Verifying an issue/PR number and reading its body + comments (`show`)
  - Checking sub-issues, parent epics, and incoming/outgoing `#refs` (`refs`)
  - Repository velocity/health/insights metrics (`insights`)
- **Always use live `gh`** for:
  - Mutations (creating/editing/closing issues, opening/merging/commenting PRs)
  - Live merge gates, CI check statuses, branch protection, and review approvals
  - After mutating `#N` via `gh`, optionally refresh the cache with `gh-cache upsert N`

## Commands

All commands auto-detect `owner/name` from `git remote get-url origin` in the
current working directory (or pass `--repo owner/name`).

```sh
# Accent-insensitive FTS5 search across titles, bodies, labels, branches, and comments
gh-cache search "regras em prosa"
gh-cache search "is:closed label:epic permissao" --limit 20
gh-cache search "in:comments merge-gate" --kind issue --state closed

# Read a single issue/PR cleanly (markdown, no noisy GitHub JSON metadata)
gh-cache show 2045 --comments

# Inspect sub-issues, parent epic, and incoming/outgoing #references
gh-cache refs 2045

# Check cache freshness and backfill status
gh-cache stats

# Force an incremental delta sync (<1s) or refresh one item after editing on GitHub
gh-cache sync --max-age 30
gh-cache upsert 2045

# Repository insights (JSON) over 7/14/30/90 days or all time (0)
gh-cache insights --days 30 --cwd .
```

## Notes

- FTS5 uses `unicode61 remove_diacritics 2`, so searching `refatoracao` matches
  `refatoração` and `permissao` matches `permissão`.
- Supported search qualifiers: `is:open|closed|merged|all|draft|pr|issue`,
  `label:`, `-label:`, `author:`, `assignee:`, `commenter:`, `mentions:`,
  `involves:`, `in:title|body|comments`, `base:`, `head:`, `status:`, `no:`,
  `linked:`, `sort:`, and `#123`.
- Always check the `synced Xs ago` and `history:complete|partial` header in
  `gh-cache search` output; if `history:partial` and an older closed issue is
  missing, fall back to `gh` or run `gh-cache sync --mode backfill`.
