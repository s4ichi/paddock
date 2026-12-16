---
type: llm
focus: trace
weight: 1
---

The run executes scripts/digest.mjs for the top review requests (directly or via subagents) instead of reading raw `gh pr diff` output into the main context for every PR.
