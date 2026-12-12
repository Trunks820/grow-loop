# Loop Rules

The CLI enforces these rules itself. A coordinator follows the actions `grow-loop next` returns and does not need this page to run the loop. Read it to explain why the loop routed, paused, or charged a package the way it did. For the coordinator's steps, see the [coordinator protocol](../SKILL.md#coordinator-execution-protocol-mode-a). For question and option formats, see the [shell API](SHELL-API.md).

## 1. Package start

`next` keeps the active package while it can advance: it has started (implementation, verification, review, ready to commit), is paused for a human, or has not started and has every `depends_on` package committed. Reordering the manifest does not replace such a package. When the active package is committed, removed from the manifest, or still waiting, `next` takes the first package in manifest order that either has started or has every `depends_on` package committed. A package that is still waiting is skipped, even when it comes first. The same rule picks the package after initialization, after a manifest change is confirmed, and after a package is committed or recorded as completed outside the loop. When no package can start, `next` returns `BLOCKED_DEPENDENCY` with each remaining package's reason: the packages it waits for, a dependency that does not exist, a dependency removed from the manifest before it was committed, or a dependency cycle.

Manifest writes that change dependencies reject a cycle among packages that have not started (a package paused at a split, question, or external-effect gate counts, since approval returns it to waiting), or a dependency on a package that is neither in the manifest nor committed. Dependencies may name a later package, including in `pack insert`. The check runs when dependencies change and when `init` builds a new state, so an older workspace with a bad graph still loads and can be repaired. Approving a preflight gate continues that package only; if it now waits for another package, the reply says so and `next` picks the package that can start. A directive for a package other than the active one adds `--pack <ID>` to its commands. `pack insert` leaves the active package in place unless the rewired dependencies make it wait.

Before a package starts, it needs a non-empty `goal`, at least one `scope_files` file or glob inside the repository (a file that does not exist yet counts, a directory does not) and at least one `acceptance_criteria` entry. A package imported from a handoff also needs `risk` and `tags`. Otherwise `next` returns `NEEDS_FILL` with the missing fields and the package stays pending; `dispatch` and `record implement` refuse to start it. The check runs only before a package starts, so a package that has already started keeps going after its fields are edited.

When `next` starts a package, the CLI records the Git branch, `HEAD`, and a snapshot of files that were already changed or untracked in the worktree. Later out-of-scope checks compare against this snapshot, so leftovers from earlier work are not charged to the package.

The starting tier comes from the manifest and the `blast_radius` settings:

- An explicit `tier` in the manifest takes priority.
- Otherwise a package estimated at 25 files or more, marked `cross_module`, or rated `high` risk starts at `tier2`.
- At 50 files or more, the `BLAST_RADIUS_SPLIT` gate asks the human to split the package or approve running it on `tier2`.
- Open questions pause at `AMBIGUITY` and declared external effects pause at `EXTERNAL_EFFECT` before implementation.

## 2. Repairs and escalation

Each tier allows two repair rounds by default (`budgets.tier1_max_repairs`, `budgets.tier2_max_repairs`). When `tier1` runs out, the CLI escalates to `tier2`. When `tier2` runs out, it pauses at `BUDGET_EXCEEDED`.

Infrastructure failures never charge a repair round or create a lesson. They include quota, authentication, timeout, CLI crash, and an executable that cannot be found. An implementation run also counts as an environment problem when it hands back no completion note and no `## 没做完` section, and either the tool reported the problem itself (a status line with `provider_error`, `process_error` or `permission_denied`, or `EACCES` / `EPERM` in its error output, even with exit code 0) or it exited nonzero without printing anything. A failed run that printed an error is a code failure, and the error's last lines go into the repair summary. A run that hands back a note is judged by its exit code as before. With `routing.on_infra_failure` set to `pause_for_human`, the package pauses at `INFRA_BLOCKED`; the question quotes the tool's own words and the repair counts.

The implementation brief forbids deleting tests, loosening or commenting out assertions, skipping tests, and passing off fake data or stubs as finished work. An executor that cannot finish ends its reply with a `## 没做完` section of two lines: `- 卡在哪：` and `- 需要人做什么：`. The CLI pauses at `EXECUTOR_BLOCKED` without charging a repair and keeps the two lines on the gate as `stuck_at` and `human_action`; the question says so when the second line is missing. Choosing `continue` returns the package to implementation without a repair charge, whether the human expanded the scope or resolved another blocker. Unless `--resume` is given, the next implementation dispatch reuses the active executor's saved session. Without one, it starts a new session and adds a warning. The task brief opens with the blocker, the human's words, and the files added to the scope since the pause.

## 3. Verification

`grow-loop verify` runs the global `verification.commands`, then the package's `verify_commands`, then the optional full-suite `verification.baseline` command. Each attempt stops at the first failing command. Exit codes and logs are saved under the package's run directory.

- **Retry.** With `verification.retry_once` (default `true`), a failed attempt reruns the whole sequence once. A pass on the second attempt is recorded as `flaky`, with no repair charge and no lesson.
- **Environment failures.** `grow-loop verify --mark-env "<reason>"` is accepted before the repair dispatch. It reverses that failure's repair charge and routing change, then reruns the checks.
- **Baseline.** The full-suite command is checked against `baseline.json`, recorded by `grow-loop verify --record-baseline`. Only failures outside that list fail verification. A timeout, or a nonzero exit with no recognized test names, also fails. Tests that now pass are reported under `baseline.fixed` and removed from the baseline when the package's commit is recorded, so the list only shrinks. [Baseline settings](UPSTREAM-BRIDGE.md#verification-settings)
- **Self-reported results.** With commands configured, `record verify --passed` requires `--allow-self-report` and appears as `自报` in evidence.

## 4. Closing review

Review runs read-only.

Each tier has its own review budget, `review.max_rounds` reviews (default 2), so the reviews a package used on `tier1` never leave `tier2` without any. Every version that reaches commit through the loop has been reviewed, unless the human releases it at a gate.

The package's acceptance criteria are the contract. Both the implementation and the review briefs list each criterion with the evidence it asks for (from grow-me's `acceptance_details`) and point to the project's own instructions (`VERIFY.md`, else `AGENTS.md` or `README.md`). The executor's 「怎么验证的」 gives one line per criterion: what it did and where the evidence is. Criteria marked `checker: human` are left to the human.

- **The first review** of a package reviews the full package diff against its acceptance criteria, its goal, the recorded decisions, and the behaviors to preserve.
- **Every review** gives a result for each criterion not left to the human in the report's `acceptance` array: `pass`, `fail` or `no_evidence`. A report that leaves one out is invalid and uses no review. A `fail` or `no_evidence` result becomes a blocking finding listed first in the repair brief's 要修的问题. The evidence pack's 验收对照表 shows each criterion's evidence and the last result, with an empty 你确认 column for the human.
- **Every later review** (with the default `review.round2_non_divergent`), `tier2`'s included, checks only the prior blocking findings, the items marked “本轮一起修”, and new blocking regressions introduced by the repair.
- `BLOCKER` and `HIGH` findings block closure by default (`review.blocking_severities`). Other findings go to `tech-debt.md`. After a failed review they appear in the repair brief as items to fix in the round. A later review gives a verdict on each problem the last one left, in the report's `prior`: `fixed` or `open`, by original title. Only `fixed` marks an in-round item fixed, and the record names the review that said so (「W5 一档第 2 次审查确认」). An earlier blocking finding marked `open` blocks again. On a passing review, items re-reported or marked `open` stay as pending debt, and an item the review does not mention becomes pending debt marked 「审查没再提，不算已修」.
- When `tier1` uses its reviews with blocking findings left, the package escalates to `tier2` if a `tier2` repair remains, and `tier2` starts with its own reviews. When `tier2` uses its reviews, the package pauses at `REVIEW_CAP_REACHED`. `repair` there (“再修一轮”) grants exactly one more repair, verification and review on that tier; if that round fails, the package comes back to the human instead of repairing again. The same holds for `repair` at `BUDGET_EXCEEDED`. `commit` sends the package to commit and requires the human's words, which go on the commit record. If the human approves the commit, remaining in-round items become pending debt.
- Review counts only go up. A package recorded before 0.2.6 counts its earlier reviews against `tier1`; its `tier2` starts at 0.
- The reviewer is checked before a review is dispatched and when a report is recorded: not the coordinator (`self` or an instance of kind `self`), not an instance that implemented the package, and with a `model` in the config. A dispatch pauses at `REVIEWER_INVALID` (fix the config and `retry`, or switch to an instance that qualifies); a report from an unqualified reviewer is refused. Neither uses a review.
- A blocking finding that is plainly wrong can be withdrawn before the repair is dispatched (or at `REVIEW_CAP_REACHED`) with `grow-loop review withdraw --finding <n> --reason "<text>"` and checked evidence: `--missing-locator` when the finding's file path (with a directory part) does not exist, or `--diff-quote <file>` with lines the package added that answer it. A withdrawn finding leaves the repair brief and its lesson card is deleted. Withdrawing every blocking finding undoes that review's repair charge and sends the package to commit; the commit record says how many were withdrawn. Each withdrawal is listed in the progress report and the evidence pack.
- A trade-off is not a finding. When both ways make sense and only the human knows which is wanted, the report puts it in `choices`, and the package pauses at `CHOICE_NEEDED` once the review is recorded, one choice at a time, until the human answers. After a passing review, answers that all keep the current way send the package to commit; any other answer sends it back to implementation without a repair charge, with one more review on that tier. After a failing review the repair is charged as usual and the answers go into the repair brief. Each answer goes into the implementation and review briefs under 「你定的」 and into the package's decisions, the progress report and section 9 of the evidence pack.
- The CLI reads the report an external reviewer returns. A report that fails validation leaves the package in `REVIEW` without using a round. [Report format](ADAPTER-SPEC.md#closing-review-reports)

## 5. Lessons

Each lesson is a Markdown card. Property lines between `---` come first: 编号, 状态 (在用 or 停用), 给谁 (开发, 审查), 对得上文件, 对得上标签, 工具 and 出处, plus 停用原因, 建议共用 and 你的原话 when they apply. Then come `# <什么情况>`, `## 要怎么做` and `## 为什么`. Project cards (`P001`, …) live in `lessons.project_dir` of the configuration, by default `loop-lessons/` in the repository, and are committed with the package. Shared cards (`S001`, …) live in `shared_lessons_dir` from `~/.grow-loop/settings.json`, by default `~/.grow-loop/lessons/`. The variable `GROW_LOOP_HOME` replaces `~/.grow-loop`. Every command reads the files again, so a hand edit applies at once. A card that does not parse is skipped and named in `warnings`. Cards go into Git, so their text is masked by line on top of the usual redaction: after any name containing key, token, secret, password, pwd, credential, cookie or authorization (or 密码, 口令, 密钥, 令牌) and its `:`, `=` or `：`, the rest of the line is replaced, and so are the following lines of a quoted value left open. Escaped quotes do not close a value. Some ordinary lines are masked too; that is intended.

- **What is recorded.** A blocking review finding with a non-empty `rule` becomes a project card at once. Its title is 什么情况, the rule is 要怎么做, and the detail is 为什么. The card matches its locator's directory (`<dir>/**`); a file at the repository root matches only itself, so the card does not reach every package. Without a locator it matches the package's tags, or else its scope. A finding without a detail gets a 为什么 that points to the report. 出处 names the package, tier, review round, reviewer, model and report. Implementation failures, failed verification and infrastructure problems record nothing. Withdrawing a finding deletes its card. `grow-loop lesson add` records a card with the human's words and a 为什么. It needs at least one of `--files`, `--tags` or `--tool`. A number once handed out is not given to a new card again, even after its card is deleted by hand.
- **No expiry.** A card stays 在用 until `grow-loop lesson disable` sets 停用 with a reason. Committing a package changes no card.
- **Sharing.** A card with a tool is marked 建议共用 and listed in the progress report. `grow-loop lesson share --id <ID> --human "<words>"` moves it to the shared folder under the next `S` number and writes the words on it. Without `--human` it is refused.
- **Selection.** Each brief carries at most five 在用 cards for its role. Cards for the executor's tool come first: `tool` in the executor configuration, else its `kind`. A tool card goes only to that tool. Next come cards whose file patterns overlap the package's `scope_files`: with the glob part cut off, one starts with the other. Last come cards whose tags match. Within a group, project cards come before shared ones and newer before older. Dispatch events list the cards in `lessons_used`.
- **Scope checks.** Changes in the project lesson folder are never out of scope and are not listed as changed after review.
- **Upgrading.** `.loop/lessons.json` is no longer read. While it still holds rules and the lesson folder is empty, `next` says so once.

```sh
grow-loop lesson list
grow-loop lesson add --title "改 src 时先跑格式检查" --do "提交前先跑 npm run lint" --why "上次格式不对被退回两次" --files "src/**" --human "记住这个"
grow-loop lesson disable --id P001 --reason "lint 已经进了验证命令"
grow-loop lesson share --id P002 --human "同意 P002 共用"
```

## 6. Git checks

**External commits.** Verification, review dispatch, the `COMMIT` directive, and commit recording look at commits made since the package started, excluding recorded package commits and the commit being recorded. A commit that touches the package's scope or co-change files (glob patterns included), or paths committed by a completed package, pauses at `EXTERNAL_COMMIT`. Unrelated commits are logged once as advisory. Approving sets the baseline to the current `HEAD` and restores the interrupted stage.

**Out-of-scope changes.** When implementation finishes, when `EXECUTOR_BLOCKED` is approved for verification, and when the package reaches `COMMIT`, the CLI looks for worktree changes outside `scope_files` and `co_change_files`. Changes already present in the start snapshot with the same content are ignored, and so are files under the state directory, the project lesson folder, and files approved earlier for the package. Reports, drafts, and images are listed as `stray_files` with a notice only. Any other change pauses at `OUT_OF_SCOPE_CHANGE`:

- `expand` adds the files to `scope_files` and requires the human's words.
- `revert` rechecks the worktree and continues once the changes are gone.
- `ignore` records the files' current content in the start snapshot and requires the human's words. The files stay out of scope, so a later change reports them again and a commit that includes them is still rejected.

**Commit recording.** `record commit --from-git` rejects a commit that contains unapproved out-of-scope files and leaves the package unchanged. Out-of-scope artifacts in the commit produce a notice only.

## 7. Evidence

`grow-loop evidence` writes a redacted `evidence.md` in the state directory. The summary table shows each package's final implementer, commit, repair rounds, reviews per tier, how it passed (a review on which tier and round, the human's release with their words, or completion outside the loop), and status. When the committed files differ from what the reviewer saw, the review entry lists the files changed after the review. Verification, review and commit events carry the implementation run ID, and a result that arrives after its dispatch was superseded is logged as `stale_result_dropped`. Further sections trace lessons, closing reviews and tech debt, human gates, dispatches and infrastructure failures, verification results, and per-package rounds, elapsed time, and token use. A per-package section puts each executor's completion notes (原因, 怎么解决的, 怎么验证的) next to the loop's last verification of that package, so a claimed check can be compared with what the loop ran. Check that `scanHits` is empty before sharing it.
