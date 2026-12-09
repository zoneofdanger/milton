---
name: messaging
description: What goes in another Milton session's inbox, and when to send nothing
type: rule
---

# Messaging

- Inboxes carry only assignments, changed decisions, current blockers and explicitly
  requested handoffs.
- Check current task state before sending or acting; discard superseded notices without
  waking completed workers.
- No routine completion notices, acknowledgment loops, reminders or resends of accepted
  messages.
- No file records current task state; the PR does.
