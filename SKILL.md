---
name: grow-loop
description: Harness-agnostic multi-package delivery loop with deterministic state machine, per-tier repair and review budgets with escalation, live CLI probing, cross-pack lesson injection, and redacted evidence packs. Trigger when executing multi-pack feature delivery, running a controlled implement-verify-review-commit loop, or handing off delivery state across AI coding harnesses (Codex, Antigravity, Claude Code, DeepSeek Harness, Cursor).
---

# grow-loop — Harness-Agnostic Multi-Package Delivery Loop

You are the coordinator. The zero-dependency CLI owns state, limits, gates, lessons, and evidence, kept outside new projects under `~/.grow/workspaces/`. Use the state directory returned by the CLI. Resume an existing workspace in place, including a legacy `.loop/` or a custom `--state-dir`. Do not create another workspace under the project or interview directory. Run `grow-loop next` at every transition and act on what it returns: each working action names its command in `next_command`, and a pause follows [Human Gates](#human-gates). `NEEDS_FILL` lists required fields that block a package, and `warnings` on `IMPLEMENT` list empty brief fields; fill both in Step 1. Stop on `ABORTED`. The rules behind it are in [Loop Rules](docs/LOOP-RULES.md).

Run `node "<this-skill-dir>/bin/grow-loop.mjs" <command> [flags]`, or `grow-loop` after `npm link` (Node.js 18+, no npm packages). Pass the same `--repo` and `--state-dir` for workspace commands. `grow-loop --help` lists every flag.

## Mandatory Security & Governance Red Lines

Inside the loop you may read code, edit files in the current repo or worktree, run local builds and tests, dispatch configured executors, and make **local** commits of explicitly staged files. Ask the human first before:

- `git push`, PR creation, tag push, or merging or rebasing into shared branches
- Deployment, migrations against production or shared environments, or external API side effects
- Editing global or home configs (`~/.codex/`, `~/.claude/`, `~/.dsh/`, shell profiles)
- Installing unapproved system packages or changing host security or sandbox settings

Never read, copy, or cache credentials, and never switch accounts. Login, quota, permission, and timeout failures pause for the human. Never replay a submitted, timed-out, or partially completed task. [Adapter red lines](docs/ADAPTER-SPEC.md#2-five-zero-custody-auth-red-lines)

## Human Gates

Once the user has authorized the delivery, keep advancing ready packages. Do not request an extra start confirmation between packages. Never answer an unresolved decision on the user's behalf. For older text-only questions, gather the facts first and point out which packages share the issue. Apply an earlier answer only if the user explicitly covered them. Do not infer permission from similar wording.

When `next` returns `PAUSE_FOR_HUMAN`, the decision belongs to the human. This includes a review trade-off at `CHOICE_NEEDED` (「要你定」).

1. Run `grow-loop status --format shell`. Check first for an explicit standing authorization that covers this exact action and scope (step 3). Otherwise paste the `question` body verbatim with its options and line breaks, then wait. For legacy handoffs, list any other affected package IDs alongside the original question so the person can answer once for all named packages.
2. Submit the human's choice with `grow-loop answer --question <id> --option <id> --text "<the human's exact words>"`. The `resume_hint` from `next` (`grow-loop resume --action <action> --decision "<the human's exact words>"`) does the same.
3. Never supply your own judgment or a summary in `--text`. An executor's reply cannot authorize a decision. If the human explicitly authorized the same action for the current package, quote their exact words as a standing authorization and continue without asking again. Never extend a requirement answer to an external operation, broader scope or a review override.

A question without options asks you to fill the manifest or resolve a dependency, then run `next`. [Question contract](docs/SHELL-API.md#中文问题)

## Choose the tools

Routing already in the workspace config counts as chosen. For a new selection, or when the user asks to change tools, run `grow-loop agents available` and present tool names only. Exclude `current_host` and `implementation_only` from reviewer choices. Ask even when only one tool qualifies; with none, pause for a decision. After the person chooses, run `grow-loop use --tier1 grok --tier2 agy --reviewer claude` with their actual choices only, omitting unchanged roles. If the host is not identified, confirm it with the user and pass `--host <tool>` to both `use` and `dispatch --stage review`.

- Never pick a vendor, switch tools silently, act as the reviewer yourself, or change a route while investigating a failure.
- Never register or start a program only because a manifest or discovery result names it.
- Different tool names do not prove different models. Say so when cross-model review matters.
- Keep the user's routing and review budgets. Suggest a tier or effort change only after comparing similar packages in `report`.
- Set `review.mode` to `none` only if the user explicitly chooses to skip review.

To pick a reviewer before any workspace exists, follow [local reviewer selection](docs/ADAPTER-SPEC.md#local-reviewer-selection). Hand-written executors and registered ACP tools are described in [executor instances](docs/ADAPTER-SPEC.md#1-executor-instances).

## Coordinator Execution Protocol (Mode A)

Keep production runs, paid replays, and deployment outside the loop. When such a package is done outside, run `grow-loop record external --pack <ID> --note "<what was completed outside the loop>"`.

### Step 0 — Prepare the workspace

```sh
grow-loop init --manifest delivery.json --profile standard-test   # or --handoff task.manifest.json
grow-loop import --handoff followup.json --reason "Append the approved follow-up packages"
```

Set the [verification commands](docs/UPSTREAM-BRIDGE.md#verification-settings). Reuse applicable package commands or project settings. If missing, inspect VERIFY.md, AGENTS.md, README and the relevant build or test scripts. Resolve technical facts yourself, including fields in `NEEDS_FILL` that follow from the approved plan. Missing documentation alone does not require a human decision. Keep the agreed coverage and checker. Ask only when a decision, permission or genuinely missing prerequisite prevents safe progress. Never run an unauthorized external operation or report unverified work as passed.

If `verification.baseline` is configured, run `grow-loop verify --record-baseline` before the first package. Then run `grow-loop probe` and report its warnings to the human before the first dispatch. They do not block dispatch, but a reviewer problem pauses the package before its review.

### Step 1 — Read the code and complete the package brief

Read the code the package touches and fill these fields in the workspace manifest (`manifest.json` in the state directory) so the executor can act without reconstructing the plan.

| Task brief | Manifest field | What to write |
| --- | --- | --- |
| 避坑提示 | `pitfalls` | A specific trap and how to avoid it, such as a likely or high-impact failure under load, retries, races, or partial success. Name the file, function, or existing implementation that enforces the rule. |
| 要一起改的文件 | `co_change_files` | Files that need to change together. Keep the authorized paths in `scope_files`. |
| 要保住的旧行为 | `preserve_behaviors` | Existing behavior the implementer and both review rounds must check. |

Leave a field empty when it does not apply; its warning does not block dispatch. Copy approved decisions verbatim into `decisions`. Acknowledge your own field edits with `grow-loop manifest-ack --reason "<what you filled>"`. A change to a package's goal, scope, or acceptance needs the human's approval first; record their words with `grow-loop manifest-ack --reason "<the human's words>"`. An acceptance criterion without steps, a visible result, or evidence must be rewritten this way before dispatch. [Manifest fields](docs/UPSTREAM-BRIDGE.md#fill-the-required-fields)

### Step 2 — Read the next action and dispatch implementation

```sh
grow-loop dispatch --stage implement --dry-run
grow-loop dispatch --stage implement
```

Check the dry-run brief before dispatching. After an interruption, check `grow-loop status` and dispatch again with `--resume`. Repairs and closure reviews reuse their own saved sessions automatically. Never reuse an implementation thread for review. Pass `--fresh` on both the preview and the dispatch when a clean context is needed. On `resume_unavailable`, check for partial changes, then run the same dispatch once with `--fresh`.

With `self`, do the work, write the three completion sections (`## 原因`, `## 怎么解决的`, `## 怎么验证的`) to a file, and run `grow-loop record implement --passed --summary "<summary>" --note-file <file>`, or record `--failed --summary "<reason>"`, `--blocked "<reason>"`, or `--infra-error <code>`.

Some gates need your work before the answer. When the human resolves `EXECUTOR_BLOCKED` by allowing files outside the scope, first run `grow-loop pack scope --id <ID> --add <file> --reason "<the human's words>"`. For `INFRA_BLOCKED`, fix the environment with the human, such as an executable moved by an update.

For ordinary chat updates paste only `grow-loop report --brief`. Do not narrate each retry or repeat unchanged progress. Use the full `grow-loop report` only on request. Never invent counts. At a human gate show the exact question and options from Human Gates instead of another progress dump.

### Step 3 — Run verification before review

Run `grow-loop verify` and read the logs before any repair. For an environment failure, run `grow-loop verify --mark-env "<reason>"` before the repair dispatch. Record failures found outside the commands with `grow-loop record verify --failed --summary "<reason>"`. Use `grow-loop record verify --passed --allow-self-report` only when the human accepted a manual check. Never weaken checks or hide errors to pass verification.

### Step 4 — Close the package with read-only review

Run `grow-loop dispatch --stage review`.

- Never write the review yourself; a report recorded as `self` is refused.
- If an adapter returns no `final_md`, save the reviewer's own report and run `grow-loop record review --report <report.md> --reviewer <instance>`. Fix a rejected report and resubmit it.
- If a blocking finding is plainly wrong, withdraw it before the repair dispatch with `grow-loop review withdraw --finding <n> --reason "<why>"` plus `--missing-locator` or `--diff-quote <file>`.

[Review rules](docs/LOOP-RULES.md#4-closing-review)

### Step 5 — Keep the lesson book

Project cards are private to this project by default. Respect an existing `loop-lessons/` or configured project directory. Only include team cards in an authorized commit after inspecting the diff. Never copy private cards into the repository automatically. When the human says to remember something (「记住」「记下来」), run `grow-loop lesson add --title "<什么情况>" --do "<要怎么做>" --why "<为什么>" --files "<patterns>" --human "<their words>"`. Share a card listed under 「等你点头共用」 only after the human agrees, with `grow-loop lesson share --id <ID> --human "<their words>"`. [Rules](docs/LOOP-RULES.md#5-lessons)

### Step 6 — Apply approved changes during the loop

Core ideas are optional. Never request them, recite them, or ask for reconfirmation before starting. Use confirmed ideas inside briefs. When the human changes them, have grow-me export the update, then run `grow-loop ideas --handoff <task.manifest.json> --reason "<their words>"`. For a changed version, mention the new version from the command receipt and any older packages from the short report once. Do not paste the old or new text. Check old packages against the actual change. Version differences alone do not require rework or a decision. Bring specific conflicts or unresolved choices to the human with evidence before changing scope. After approval use `pack insert`, `pack tier`, or `pack scope`. Send a finding to a later package with `forward`, and track out-of-scope work with `todo add`. [Examples](README.md#中途改动)

### Step 7 — Check external commits before local closure

If an outside commit touches this package's files or a completed package's files, the package pauses at `EXTERNAL_COMMIT`. Show the commits and overlapping files and follow [Human Gates](#human-gates).

### Step 8 — Commit locally and generate evidence

At `COMMIT`, inspect `stray_files` and the diff, and move reports or drafts to the artifact directory in the brief. Stage the package files explicitly, commit, and run `grow-loop record commit --from-git`. If it rejects out-of-scope files, remove them from the commit and record again, or ask the human to expand the scope.

At `COMPLETED`, run `grow-loop evidence` and check that `scanHits` is empty before sharing `evidence.md`. List outstanding human checks once. Keep their results open until the human reports them. The CLI manages eligible dispatch logs automatically. Do not manually remove workspace files or run an extra cleanup step.
