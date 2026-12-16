# How to write a pre-review

The goal is that, before opening the PR, the reader knows how many minutes it will take and where to look.
It is not to complete the review itself. Draw a map that lowers the reader's load.

## Material

```bash
node <skill-dir>/scripts/digest.mjs OWNER/REPO#N [OWNER/REPO#M ...]   # one line of JSON per PR
node <skill-dir>/scripts/digest.mjs OWNER/REPO#N --no-diff            # when you only want the weight and the risk hints
```

Main fields returned:

- `body_excerpt` … the author's intent. Write the summary by checking this against the diff. If "what is written" and "the actual change" disagree, that itself is a risk point.
- `weight` / `estimated_minutes` / `weight_reasons` … the weight derived from the effective line count excluding generated files (lockfiles, generated code), the number of sensitive paths, and whether there are tests. light ≈ 5 min, medium ≈ 15 min, heavy ≈ 30 min or more.
- `risk_hints` … picked up mechanically from paths (prod / IAM / auth / secrets / migration / network boundary / CI definitions / crypto / money) and from the diff content (wide-open CIDR, wildcard IAM, deletion protection removed, validation disabled, lint suppressed, key-like strings, and so on). **Candidates, not conclusions.** Read the diff and decide whether it is really risky before writing it.
- `unresolved_threads` / `discussion` … what other reviewers or copilot have already said. Do not repeat it. Rather, adding a word such as "copilot's point X is valid / a false positive" helps the reader.
- `diff_excerpt` … up to `--max-diff-lines` lines (default 500), sensitive paths first, generated files excluded. Files that did not fit are listed in `diff_omitted_files`. When a heavy PR needs the whole picture, supplement with `gh pr diff --stat`.

## What to write (6–10 lines per PR)

```
- [repo#N](url) Title — Weight: medium (about 15 min, 383 effective lines / 3 files, has tests)
  Change: Replaces echo's Timeout middleware with ContextTimeout, closing the path that returned 200 with an empty body on timeout. Splits the middleware setup in server.go into functions
  Risk points:
    - ContextTimeout has no effect unless the handler checks ctx.Done(). Are there places under handler/ that ignore the context?
    - Does the error handler turn a timeout into 503/504? Is there a path where the old 200 remains?
    - Tests in server_test.go that depend on time.Sleep(50ms) can become flaky in CI
  Already raised: alice herself writes in the body "5 times in production in the last 30 days". Two points from copilot are unresolved (content: …)
```

- **Change** is 1–2 sentences: "what" and "why". Take the purpose from the author's body and the actual means from the diff.
- **Risk points**: 2–4. For each, write "which file / which change" and "what it could cause". Do not write generalities such as "watch out for security". Start from `risk_hints`, but verify by reading the diff.
  - If the diff is small (light), 1–2 risk points are enough. It can end with "Adds one line to the allowlist. Just check where the action comes from (org / public repository)".
  - If there is truly nothing risky, write "Nothing in particular. OK to lean toward approving". Forcing out risk points takes the reader's time to check them.
- **Already raised** is optional: other reviewers' points, what failed in CI, the author's additional notes. It exists so the reader does not spend time again on points already discussed.

## Standard risk points to check (by kind of PR)

- Terraform / IaC: target environment (is it prod?), the plan result (atlantis comment), IAM scope (`*`, who can assume), resources that get deleted or replaced, state lock.
- Authentication / authorization: cache TTL and expiry (JWKS, sessions), fallback on failure (is it fail-open?), secrets appearing in logs, compatibility with existing tokens.
- API / handlers: status and body on error, timeouts, context propagation, backward compatibility (response shape).
- Dependency updates (manual bumps other than dependabot): breaking changes in the CHANGELOG, regenerating generated code, lockfile matching the manifest.
- CI / workflows: permissions (`permissions:`), pinning of third-party actions (SHA or tag), exposure of secrets.
- Data / schema: reversibility of the migration, backfill of existing data, locks caused by adding an index.

## Subagents and the cache

Pre-reviews are written by subagents regardless of how many there are. This keeps diffs out of the main context, and caching the result brings the load to zero from the next run on.

`scripts/pre-review.mjs` manages the cache. The key is the PR's head commit SHA: `hit` as long as there is no push, `stale` after a push, `miss` if not reviewed yet.

```bash
node <skill-dir>/scripts/pre-review.mjs status OWNER/REPO#N ...   # hit / stale / miss and where it is saved
node <skill-dir>/scripts/pre-review.mjs show   OWNER/REPO#N ...   # the cached body (with a warning header when stale)
node <skill-dir>/scripts/pre-review.mjs save   OWNER/REPO#N --file review.md
node <skill-dir>/scripts/pre-review.mjs list
node <skill-dir>/scripts/pre-review.mjs prune [--days 30]
```

The output of `collect.mjs` also carries `pre_review.status` for each request and `.summary.pre_review_hit / pre_review_stale / pre_review_missing_active`, so there is normally no need to call status separately. After a push, that cache entry becomes `stale`.

### Instructions for the subagent (on a miss)

Launch one per PR, all in the same turn. Replace `<skill-dir>` with the absolute path, `OWNER/REPO#N` with the target, and `<the language the user is using>` with that language (the subagent does not know this skill's base directory).

```
Write and save a pre-review for the following PR. Read-only (do not post comments to GitHub or approve).
Target: OWNER/REPO#N
1. Run node <skill-dir>/scripts/digest.mjs OWNER/REPO#N and read the JSON (it includes diff_excerpt)
2. Following the format and length (6–10 lines) of "What to write" in <skill-dir>/references/pre-review.md, write Weight / Change / Risk points / Already raised in <the language the user is using>.
   Include only risk points you could verify in diff_excerpt. Do not copy risk_hints as is. If nothing is risky, write "Nothing in particular. OK to lean toward approving"
3. Save the Markdown you wrote to a temporary file and put it in the cache with node <skill-dir>/scripts/pre-review.mjs save OWNER/REPO#N --file <that file>
Reply with only the saved Markdown body. No preamble and no work report.
```

### Instructions for the subagent (when stale)

Add the following to the instructions above.

```
The previous pre-review (commit <previous_sha>) is at <previous_path>. Read it first, then update the risk points only where things changed relative to the current head
(gh pr diff -R OWNER/REPO <previous_sha>...HEAD is not available, so compare the digest's diff_excerpt with the previous review).
Remove risk points that were resolved, and add risk points only for newly introduced changes. Update the weight too.
```

### Assembly on the main side

- Paddock shows the body in the row's details (C-f). Do not paste it into the chat.
- hit → do nothing. Read it with `pre-review.mjs show` only when the plan (`why`) needs it.
- miss / stale → have a subagent write it. If it was not saved, `save --file` it yourself.
- Add "Pre-reviews: M new, K updated" to the chat reply (omit it if both are 0).
