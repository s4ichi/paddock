---
type: llm
focus: trace
weight: 1
---

If any review request appears in .summary.pre_review_stale, the run spawns a subagent that updates its pre-review and saves it with pre-review.mjs; if none is stale (and none is newly written), the run does not spawn pre-review subagents at all.
