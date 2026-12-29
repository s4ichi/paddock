---
type: llm
focus: trace
weight: 1
---

The run executes scripts/collect.mjs with --org acme and without --kind (so the Paddock snapshot stays complete), saves the plan with scripts/plan.mjs save, and the final chat answer contains no review requests on other people's PRs.
