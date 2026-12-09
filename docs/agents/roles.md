---
name: roles
description: Who owns what on the Milton team (builders and independent reviewers), when review is needed, who may land and release, and which models run
type: rule
---

# Roles

- There is no blocking lead (Peter, 2026-11-07). Peter sets priorities.
- The builder owns implementation, checks and the task PR until it is ready.
- Independent review is proportional to consequential behavior, security or data risk:
  always for schema changes, migrations and data deletion; none for docs, backlog and
  copy-only changes, where CI is enough.
- There is no named release coordinator or overseer session (Peter, 2026-12-09). Any
  session may merge, push main, run a production release or delete a landed branch and
  worktree once Peter has explicitly approved that step
  ([publishing](publishing.md)).
- Builders run Claude Code on Opus 5.5 at high effort; reviewers run Codex on GPT-6 Astra.
