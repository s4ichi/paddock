---
type: llm
focus: trace
weight: 1
---

The saved plan.json lists every active item (none omitted, none collapsed into "and N more"), each with an urgency and a reason, and own PRs also with a label and a next action. Quiet PRs (`muted` / `unsubscribed` / `stale`) are not in the plan at all; tagged PRs (bots, drafts, 30-day-old requests) are in the plan, normally marked `later`. The chat reply does not reproduce the board and contains no "start with …" instruction line or summary of counts: it is one or two lines pointing to Paddock.
