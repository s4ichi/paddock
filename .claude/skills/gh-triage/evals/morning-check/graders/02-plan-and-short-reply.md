---
type: llm
focus: trace
weight: 1
---

The run saves plan.json with scripts/plan.mjs save; review requests and own PRs are distinguished by the snapshot kind (the plan does not relabel them), and every own PR entry has a label (one of the literal values `返信` reply / `修正` fix / `マージ` merge / `レビュー待ち` awaiting review). The plan contains only per-PR entries: no board-wide "start with …" line and no summary notes. The final chat answer is in the language of the prompt and short (one or two lines that point to Paddock), not a re-listing of the board and not a prose instruction about what to do first.
