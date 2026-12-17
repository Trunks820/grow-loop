---
name: grow-loop
description: Harness-agnostic multi-package delivery loop with deterministic state machine, per-tier repair and review budgets with escalation, live CLI probing, cross-pack lesson injection, and redacted evidence packs. Trigger when executing multi-pack feature delivery, running a controlled implement-verify-review-commit loop, or handing off delivery state across AI coding harnesses (Codex, Antigravity, Claude Code, DeepSeek Harness, Cursor).
---

# grow-loop — Harness-Agnostic Multi-Package Delivery Loop

You are the coordinator. The zero-dependency CLI owns state, limits, gates, lessons, and evidence, kept in `<repo>/.loop/` or `--state-dir`. Act on what `grow-loop next` returns. The rules behind it are in [Loop Rules](docs/LOOP-RULES.md).

## Locate the CLI

Run `node "<this-skill-dir>/bin/grow-loop.mjs" <command> [flags]`, or `grow-loop` after `npm link` (Node.js 18+, no npm packages). Pass the same `--repo` and `--state-dir` for workspace commands.

## Choose a local reviewer

When the user needs an independent reviewer and has not already chosen one for this request, run `grow-loop probe --local` before setup. This also works outside a workspace. Follow the [local selection protocol](docs/ADAPTER-SPEC.md#local-reviewer-selection).

1. Check the current tool, instance and model separately. The probe settles the host from one session signal, or else from the closest known AI tool in the process chain (`host.source` says which). If `host.tool` is still null or conflicts with the session, ask the user and pass the confirmed `--host`. Never guess from installed commands.
2. Show only the other candidates, including login status and which need a read-only adapter. Ask even for a single option. With none, pause for a decision. Never pick a vendor, switch silently, disable review or use yourself as a substitute.
3. Keep the user's choice and fingerprint in this request only. Recheck with `--reuse` before each use. A change, failure or unresolved requirement goes back to the user. A new choice replaces the old one. A choice alone never authorizes sending a brief.
4. A separate instance, a different CLI or two different model labels cannot establish cross-model verification. When it matters, report whether the actual models are known. A same-model subagent counts only as a separate instance.

## Mandatory Security & Governance Red Lines

### 1. Approval Envelope (Never Cross Without Explicit Human Gate)

Inside the loop you may read code, edit files in the current repo or worktree, run local builds and tests, dispatch configured executors, and make **local** commits (`git add <explicit files> && git commit`). Ask the human first before:

- `git push`, PR creation, tag push, or merging or rebasing into shared branches
- Deployment, migrations against production or shared environments, or external API side effects
- Editing global or home configs (`~/.codex/`, `~/.claude/`, `~/.dsh/`, shell profiles)
- Installing unapproved system packages or changing host security or sandbox settings

### 2. Five Zero-Custody Auth Red Lines

- **Zero credential custody.** Never read, copy, proxy, or cache OAuth tokens, cookies, API keys, or CLI credential stores. The user signs in to every executor CLI.
- **No silent account rotation.** Never rotate accounts or proxy subscription pools behind the user's back. Quota, auth, and timeout failures pause for the human by default.
- **Read-only probing, no secret echo.** `grow-loop probe` runs bounded local checks, never paid model calls. Logs, events, and evidence are redacted.
- **No blind auto-approve.** Reviewers run read-only. Implementers get only the workspace write access they need.
- **Non-invasive runtime.** Never change external CLI configs or silently install tools globally.

## Human Gates

When `next` returns `PAUSE_FOR_HUMAN`, the decision belongs to the human.

1. Run `grow-loop status --format shell` and paste the `question` body verbatim with its options, then wait. The body already says why the loop stopped, where things stand, what each option does and which one is recommended; do not summarize or reword it.
2. Submit the human's choice with `grow-loop answer --question <id> --option <id> --text "<the human's exact words>"`. `grow-loop resume --action <action> --decision "<the human's exact words>"` also works.
3. Never answer on your own judgment or put your own summary in `--text` or `--decision`. An executor's reply is input, not an answer.
4. If the human gave a standing authorization for this kind of gate, you may answer it. Quote the authorization verbatim and say it is a standing authorization.

A question without options asks you to fill the manifest or resolve a dependency, then run `next`. [Question contract](docs/SHELL-API.md#中文问题)

## Coordinator Execution Protocol (Mode A)

Keep production runs, paid replays, and deployment outside the loop. When such a package is done outside, run `grow-loop record external --pack <ID> --note "<what was completed outside the loop>"`.

### Step 0 — Prepare the workspace

```sh
grow-loop init --manifest delivery.json --profile standard-test   # or --handoff task.manifest.json
grow-loop import --handoff followup.json --reason "Append the approved follow-up packages"
```

For a new selection, run `grow-loop agents available` and present tool names without transport details. Exclude `current_host` and `implementation_only` from reviewer choices. After the person chooses roles, run `grow-loop use --tier1 grok --tier2 agy --reviewer claude` with their actual choices only. Omit unchanged roles. If automatic host identification fails, confirm the host and pass `--host <tool>` to both `use` and `dispatch --stage review`. Recheck after switching assistants. This saves the role choices for this workspace. Never infer consent or change an existing route while investigating a failure. A tool marked `check_on_use` is selectable, with actual capabilities checked on dispatch. Missing login, quota and permission failures pause the work. Do not replay a submitted task.

For advanced settings in the state directory's `config.json`, map `routing.tier1`, `routing.tier2`, and `routing.reviewer` to [executors](docs/ADAPTER-SPEC.md#1-executor-instances), with a reviewer model different from the implementer's. The reviewer cannot be `self` or one of the package's implementers and needs a `model` in its executor entry. `"model": "default"` registers the CLI's own default: dispatch passes no `--model`, and the record says `default`. Otherwise the review pauses at `REVIEWER_INVALID`. Set `review.mode` to `none` only if the user explicitly chooses to skip review. The commit record then says no review ran. Set the [verification commands](docs/UPSTREAM-BRIDGE.md#verification-settings). If `verification.baseline` is configured, run `grow-loop verify --record-baseline` before the first package. Run `grow-loop probe`.

Compare similar packages in `report` and section 6 of `evidence.md` before suggesting a tier or effort change. Keep the user's routing and review budgets. Optional [per-stage effort](docs/ADAPTER-SPEC.md#dispatch-state-and-resume) changes the selected instance's reasoning setting only.

An explicitly registered [ACP tool](README.md#漏检与-acp) may serve as an executor. Never register, replace, or start a detected program based only on a manifest or discovery metadata. A custom ACP reviewer needs explicit read-only registration. Built-in routes use the selected tool and negotiate permissions before sending. Require a distinct program with read-only access. Do not substitute a hand-written report. Pause on permission requests or a failed connection and check the files before retrying.

### Step 1 — Read the code and complete the package brief

Read the code the package touches and fill these fields so the executor can act without reconstructing the plan.

Check how data volume, request rate and concurrency affect database, memory and network costs. Trace likely or high-impact failures such as invalid inputs, retries, races, dependency outages and partial success. Put concrete risks in `pitfalls` and existing guarantees in `preserve_behaviors` when relevant. Apply the same checks in self execution and verification. Distinguish evidence from assumptions and keep the approved scope and acceptance criteria intact.

| Task brief | Manifest field | What to write |
| --- | --- | --- |
| 避坑提示 | `pitfalls` | A specific trap and how to avoid it. Name the file, function, or existing implementation that enforces the rule. |
| 要一起改的文件 | `co_change_files` | Files that need to change together. Keep the authorized paths in `scope_files`. |
| 要保住的旧行为 | `preserve_behaviors` | Existing behavior the implementer and both review rounds must check. |

If an acceptance criterion has no steps, no visible result or no evidence (see grow-me's writer guide), rewrite it before dispatch, show the human, and record the change with `grow-loop manifest-ack --reason "<the human's words>"`. Copy approved decisions verbatim into `decisions` (grow-me handoffs carry them). `NEEDS_FILL` blocks a package that lacks a `goal`, `scope_files` or `acceptance_criteria`, and an imported package that also lacks `risk` or `tags`. Acknowledge your own edits with `grow-loop manifest-ack --reason "<what you filled>"`. A change to a package's goal, scope, or acceptance needs the human's approval first. Record their words as the reason. [Manifest fields](docs/UPSTREAM-BRIDGE.md#fill-the-required-fields)

### Step 2 — Read the next action and dispatch implementation

Run `grow-loop next` at each transition. Stop when it returns `ABORTED`, and generate evidence on `COMPLETED`.

When you report progress to the human, paste the output of `grow-loop report`. Do not state counts it does not contain. When you cite another number, such as a test count or a commit, name the command that printed it.

```sh
grow-loop dispatch --stage implement --dry-run
grow-loop dispatch --stage implement
```

Check the dry-run brief before dispatching. After an interruption, check `grow-loop status` and dispatch again with `--resume`. With `self`, do the work, write the three completion sections (`## 原因`, `## 怎么解决的`, `## 怎么验证的`) to a file, and run `grow-loop record implement` with `--passed --summary "<summary>" --note-file <file>`, `--failed --summary "<reason>"`, `--blocked "<reason>"`, or `--infra-error <code>`.

Same-package repairs and closure reviews automatically request separate saved sessions for matching routes. Re-read the current brief, decisions, diff and evidence on each turn. Never reuse an implementation thread for review. Use `--fresh` on both the preview and dispatch when a clean context is needed. On `resume_unavailable`, check for partial changes and run the same dispatch with `--fresh` once under the existing authorization. Never blindly replay a timed-out or partially completed task.

Gates after implementation:

- **`EXECUTOR_BLOCKED`.** Show the executor's reason. If the human resolves the blocker, choose `continue`. When that means editing files outside the scope, first run `grow-loop pack scope --id <ID> --add <file> --reason "<the human's words>"`. `retry` starts over, and `approve` is for finished code.
- **`OUT_OF_SCOPE_CHANGE`.** Show the files. `expand` adds them to the scope, `revert` follows undoing them, and `ignore` means they came from outside this package.
- **`INFRA_BLOCKED`.** Fix the environment, such as an executable moved by an app update, or switch executors.

### Step 3 — Run verification before review

Run `grow-loop verify` and read the logs before any repair. For an environment failure, run `grow-loop verify --mark-env "<reason>"` before the repair dispatch. Use `grow-loop record verify --failed --summary "<reason>"` for failures outside the commands. Use `grow-loop record verify --passed --allow-self-report` only when the human accepted a manual check.

For bug fixes, trace the failure to its cause using reproduction, logs or code. Recheck the original failure conditions and affected normal paths after repair, including the guarantees carried from the plan into `preserve_behaviors`. Report missing evidence and residual risk. Never weaken checks or hide errors to pass verification.

Loop runs the configured verification suite, including any baseline. Avoid a duplicate full build during implementation. Reproduce issues and gather any criterion-specific evidence still needed. Reviewers should inspect the latest verification logs and recheck gaps independently. A missing check cannot be counted as passed.

### Step 4 — Close the package with read-only review

Check that findings identify a location, trigger, consequence and supporting evidence. Prioritize by impact and likelihood within the current round’s scope. Keep configured blocking thresholds and closure rules unchanged. Do not impose a findings quota.

Run `grow-loop dispatch --stage review`. The report gives a result for each acceptance criterion; a report missing one is sent back. Do not write the review yourself: a report recorded as `self` is refused. If an adapter returns no `final_md`, save the reviewer's report and run `grow-loop record review --report <report.md> --reviewer <instance>`. Fix a rejected report and resubmit. When the review leaves a trade-off to the human, the package stops at `CHOICE_NEEDED` (「要你定」): paste the question as it is and record the human's pick with `grow-loop answer`. If a blocking finding is plainly wrong, withdraw it before dispatching the repair with `grow-loop review withdraw --finding <n> --reason "<why>" --missing-locator` (its file does not exist) or `--diff-quote <file>` (lines from this package's changes that answer it); the human sees every withdrawal in the report. A later review gives each problem the last one left a `fixed` or `open` verdict in `prior`. [Report format](docs/ADAPTER-SPEC.md#closing-review-reports)

### Step 5 — Keep the lesson book

Lessons are Chinese cards, one rule each. Project cards live in `loop-lessons/` and go into the package commit with the code; look over new cards in the diff before committing. A blocking review finding with a `rule` becomes a card by itself; failed builds and tests do not. When the human says to remember something (「记住」「记下来」), write a card: `grow-loop lesson add --title "<什么情况>" --do "<要怎么做>" --why "<为什么>" --files "<patterns>" --human "<their words>"`. When the report lists cards under 「等你点头共用」, ask the human. On a yes, run `grow-loop lesson share --id <ID> --human "<their words>"`. Retire a rule with `grow-loop lesson disable --id <ID> --reason "<why>"`. [Rules](docs/LOOP-RULES.md#5-lessons)

### Step 6 — Apply approved changes during the loop

When the human changes the core ideas, have grow-me update the plan and export it again, then run `grow-loop ideas --handoff <task.manifest.json> --reason "<their words>"`; the report lists packages finished under the old version. After the human approves, use `grow-loop pack insert`, `grow-loop pack tier`, or `grow-loop pack scope`. Send a finding to a later package with `grow-loop forward`, and track out-of-scope work with `grow-loop todo add`. [Examples](README.md#中途改动)

### Step 7 — Check external commits before local closure

If an outside commit touches this package's files or a completed package's files, the package pauses at `EXTERNAL_COMMIT`. Show the commits and overlapping files and follow [Human Gates](#human-gates).

### Step 8 — Commit locally and generate evidence

At `COMMIT`, inspect `stray_files` and the diff, and move reports or drafts to the artifact directory in the brief. Stage the package files explicitly, commit, and run `grow-loop record commit --from-git`. If it rejects out-of-scope files, remove them from the commit and record again, or ask the human to expand the scope.

At `COMPLETED`, run `grow-loop evidence` and check that `scanHits` is empty before sharing `evidence.md`.
