# Executor Adapter Specification

`grow-loop` separates **delivery governance** (state machine, budgets, gates, lessons, evidence) from **model execution**. Any local AI coding CLI can participate as a `tier1`, `tier2`, or `reviewer` instance by implementing a thin driver under `src/adapters/`. For the operator workflow, see the [coordinator protocol](../SKILL.md#coordinator-execution-protocol-mode-a).

---

## 1. Executor Instances

In the `config.json` returned by `grow-loop init`, `executors` maps **instance IDs** rather than vendor names. The same CLI binary can appear multiple times with different models, reasoning effort, sandboxes, or accounts:

```json
{
  "executors": {
    "self": { "kind": "self", "label": "Host Agent Harness" },
    "dsh-fast": {
      "kind": "dsh",
      "profile": "headless",
      "timeout_sec": 3600
    },
    "codex-high": {
      "kind": "codex",
      "model": "gpt-5.4",
      "reasoning_effort": "high",
      "timeout_sec": 3600
    },
    "claude-review": {
      "kind": "claude",
      "model": "sonnet",
      "timeout_sec": 1800
    },
    "custom-local": {
      "kind": "custom-cmd",
      "executable": "/opt/my-agent/bin/my-agent-cli",
      "model": "my-agent-model",
      "probe_args": ["--version"],
      "args": ["run", "--repo", "{{repo}}", "--prompt-file", "{{task_file}}", "--model", "{{model}}", "--output", "{{run_dir}}/reply.md"],
      "read_only_args": ["--read-only"],
      "resume_args": ["--resume", "{{session_id}}"],
      "session_id_pattern": "Session ID: ([a-zA-Z0-9_-]+)",
      "final_file": "{{run_dir}}/reply.md"
    }
  }
}
```

A configured `executable` is a command name or a file path. A plain name such as `codex` or `my-agent-cli` is looked up on `PATH` the way a shell finds a command. A value containing `/` or `*`, or on Windows `\` or a drive letter such as `C:`, is a file path, absolute or relative to the repository. On Windows, a name or a path without `*` that does not end in `.exe`, `.com`, `.cmd`, or `.bat` is tried with those extensions in that order, and such a path is then tried as written. A path with `*` matches as written, so include the extension. Each `*` can match characters within one directory name or filename. The resolver keeps existing files and ranks the text matched by successive wildcards from left to right, comparing digit runs numerically. For example, `26.1120.6357.0` ranks above `26.1111.9664.0`, and `10.0` ranks above `9.0`. An unreadable directory yields no matches for that branch.

For Codex Desktop on Windows, use the versioned installation directory in the pattern:

```json
{
  "kind": "codex",
  "executable": "C:/Program Files/WindowsApps/OpenAI.Codex_*_x64__2p2nqsd0c76g0/app/resources/codex.exe"
}
```

A configured path never falls back to `PATH`. If a name is not on `PATH` or a path resolves to no file, `probe` explains why the instance is unavailable, `dispatch --dry-run` adds a warning, and live dispatch pauses at `INFRA_BLOCKED` without consuming a repair attempt. Omit `executable` to look up `codex`, `claude`, or `dsh` by name on `PATH`. `custom-cmd` requires an explicit executable.

For `custom-cmd`, `{{model}}` expands to the configured `model` in `args`, `read_only_args`, and `resume_args`. If `model` is omitted, it expands to an empty string. The same `model` value identifies the executor model in the implementation record.

For `codex` and `claude`, `"model": "default"` leaves the model to the CLI: no `--model` is passed, Codex uses the model in its own config, and records show `default`. It registers a reviewer model, and it names no model to compare with the host's.

`session_id_pattern` is an optional JavaScript regular expression string with exactly one capture group. The adapter takes the first capture from the complete stdout log and falls back to the complete stderr log if stdout yields no session ID. `dispatch --resume` can substitute the saved ID into `{{session_id}}`.

`final_file` is an optional path to the CLI's last reply. It supports `{{run_dir}}`, and relative paths resolve from the repository root. The adapter writes a redacted copy to `final.md` in the run directory. If the configured file is missing or omitted, it uses the complete stdout log.

---

### Local reviewer selection

Use the standalone mode before there is a workspace. It reads the current process environment and checks known commands on its PATH. It never loads a project profile, accepts executable arguments, sends a prompt or writes Loop state. In a workspace use `grow-loop probe --routed` at startup for the assigned executors, fallback and enabled reviewer. Plain `grow-loop probe` checks all configured instances. Both record a cache and an event. Probes do not authorize actions or establish access to downstream tools.

```sh
grow-loop probe --local
grow-loop probe --local --request <request-id> --reviewer <tool> --instance <instance-id> --reviewer-model <model>
grow-loop probe --local --request <request-id> --reviewer <tool> --instance <instance-id> --reviewer-model <model> --reuse <fingerprint>
```

1. Identify the host first. `--host` wins. Otherwise a single [Codex](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/shell_environment.rs), [Claude Code](https://code.claude.com/docs/en/env-vars), [DSH](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/shell/shell-env/README.md) or [Grok](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/10-hooks.md) session signal names it (`host.source: environment`). With missing, inherited or conflicting signals, the closest known AI tool above the probe in the process chain names it (`parent_process`): process names for Antigravity, Claude Code, Codex, Cursor, DSH and Grok, and the npm package path for one started as a Node script. Cursor can host but is never a candidate. Only the process name, parent link and, for Node, the command line are read; none is printed. If `host.tool` is still null, ask the user to confirm `--host`. Use `--host-instance` for a known instance (default `self`) and `--host-model` only for a known model label. Keep those flags consistent across calls. No session ID is printed.
2. Present eligible tool names from `candidates`. The current host, duplicate identities, missing commands and known login failures are excluded. A `detection_only` clue never authorizes a call. For `check_on_use` the tool is selectable, but compatibility and authentication are checked when used. Codex and Claude can also provide login status and model names during discovery.
3. Supply the chosen tool and a short opaque request ID. Never pass a brief, account, session ID or secret. The proposed instance defaults to the tool name. A requested model is optional for selection. Explicitly matching host and reviewer model labels require a new decision. Different labels can refer to the same model. The probe always returns `cross_model_verified: false`.
4. Keep the flags and `selection.fingerprint` in the caller's current request. Repeat the choice with `--reuse` immediately before each use. The digest binds the request, host, available session identity, selected executable and status, instance and model declarations. Changing the choice means asking the user again and starting a new selection without `--reuse`. Discard the choice when the request ends.
5. Inspect `action` even when the command succeeds. On `selected`, retain the choice only. On `ask_user`, stop and resolve the reason. A recheck with outstanding `pending` items asks the user and gives no executor. Only `rechecked` gives an `executor` suggestion. A fingerprint grants no authority to call a model. A CLI login says nothing about quota or access to the requested model.

For a workspace review, match the user's choice to the actual configured instance, tool, executable and model. Check the read-only arguments with `grow-loop dispatch --stage review --dry-run`. Stop on any mismatch, wrapper or extra argument you cannot verify. Never substitute another route. Normal dispatch and report checks still apply, including exclusion of all implementers of the package. Discovery never changes routing, review limits or report formats.

### Select by name

`agents available` lists installed tools supported by the shared client. `use` binds only the selected roles to local files. The `auto` adapter accepts a tool ID and model, never project-supplied execution flags. Text-only prompts, repository reads and writes use different restrictions. For a supported implementation tool, negotiate a session first. Only an incompatible handshake before submission can fall back to a native invocation of the same tool. A resumed session keeps its transport. Do not replay timeouts or permission failures. Keep existing explicit routes for nonstandard commands.

### ACP v1 stdio

Use the [local registration commands](../README.md#漏检与-acp). The machine registry stores explicit absolute paths and literal argument arrays. Bare location entries never start a process. An ACP registration checks initialization and a fresh session without sending a prompt. It binds executable metadata, arguments and roles to a fingerprint. An ordinary local scan never starts an ACP program. A configured workspace probe performs initialization only. A successful handshake is not proof of model access.

Each dispatch starts a fresh stdio process. Grow negotiates ACP v1, sends no client filesystem or terminal capabilities and supplies an empty MCP server list. The client accepts text from the active session's assistant message chunks only. Replayed history, private thoughts, other sessions and partial answers cannot be used for acceptance. The turn must end with `end_turn`. The client rejects permission requests, cancels timed-out work and never replays a submitted prompt. Execution uses the agent's native tools and permissions.

Registration with `--review` requires a trusted read-only execution environment plus an explicit read-only mode advertised through ACP. The mode is checked again on every turn. The client rejects reported writes, execution requests, permission escalation and known mode downgrades. A wrapper or plugin can hide its actual behavior, so verify the agent's sandbox separately. Manual review reports cannot substitute for a registered ACP dispatch.

### Implementation references

| Concern | T3 Code | Orca | Loop |
| --- | --- | --- | --- |
| Identity | [The registry resolves an adapter by instance ID](https://github.com/pingdotgg/t3code/blob/2a5a659c7c934acf137b49438db393f09d539eaa/apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts#L78-L97) | [A conversation key includes execution host, agent and provider session](https://github.com/stablyai/orca/blob/f565f1128debbcd2453607265862d6ddd193cde2/src/main/agent-hooks/identity/agent-provider-key.ts#L3-L24) | The calling shell supplies hints. The coordinator confirms the host when needed. |
| Discovery | [Platform-specific PATH and executable lookup](https://github.com/pingdotgg/t3code/blob/2a5a659c7c934acf137b49438db393f09d539eaa/packages/shared/src/shell.ts#L918-L1010) | [Known commands and overrides are deduplicated on the target host](https://github.com/stablyai/orca/blob/f565f1128debbcd2453607265862d6ddd193cde2/src/main/preflight/installed-agent-detection.ts#L103-L138) | Only absolute PATH directories on this host. No login shell, installer, other WSL distro or home-directory crawl. |
| Invocation | [The Codex driver binds an instance to its adapter](https://github.com/pingdotgg/t3code/blob/2a5a659c7c934acf137b49438db393f09d539eaa/apps/server/src/provider/Drivers/CodexDriver.ts#L165-L241) | [The CLI catalog distinguishes detection, launch and prompt handling](https://github.com/stablyai/orca/blob/f565f1128debbcd2453607265862d6ddd193cde2/src/shared/agent-launch/catalog/tui-agent-config.ts#L298-L326) | Reuse the registered adapter's resolver and probe. Only normal workspace dispatch runs a task. |
| Readiness | [Account and optional model discovery have separate deadlines](https://github.com/pingdotgg/t3code/blob/2a5a659c7c934acf137b49438db393f09d539eaa/apps/server/src/provider/CodexProvider.ts#L759-L813) | [A model catalog can be unavailable, signed out or timed out](https://github.com/stablyai/orca/blob/f565f1128debbcd2453607265862d6ddd193cde2/src/cli/agents/agent-models.ts#L105-L130) | Bound local commands only. Never infer an actual model from a catalog, CLI name or label. |
| Reuse | [An unregistered adapter raises a lookup error](https://github.com/pingdotgg/t3code/blob/2a5a659c7c934acf137b49438db393f09d539eaa/apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts#L188-L197) | [The command resolver tracks file metadata for selected Git tools](https://github.com/stablyai/orca/blob/f565f1128debbcd2453607265862d6ddd193cde2/src/main/ipc/command-path/command-path-resolver.ts#L83-L130) | Recheck the selected CLI for this request. Return failures to the user. |

## 2. Five Zero-Custody Auth Red Lines

Every built-in and community adapter must implement the [Approval Envelope and Zero-Custody red lines](../SKILL.md#mandatory-security--governance-red-lines). Apply them in the driver as follows.

1. **Zero Credential Custody (BYO Local CLI Only)**
   - Never read, copy, import, proxy, or cache OAuth tokens, browser cookies, API keys, or CLI credential stores (`~/.codex/auth.json`, `~/.claude/`, `~/.dsh/`, keychains).
   - Users authenticate each CLI directly with its own official login flow.
2. **No Silent Account Rotation / Subscription Pool Proxying**
   - Never silently switch accounts, cycle API keys, or reverse-proxy subscription logins when quota runs out.
   - Quota exhaustion (`INFRA_QUOTA`) defaults to `on_infra_failure: "pause_for_human"`. Switching to a `fallback_instance` requires explicit user configuration (`on_infra_failure: "fallback"`).
3. **Read-Only Probing & Zero Secret Echo**
   - `probe()` MUST ONLY run local read-only commands (e.g., `--version`, `login status`) with a strict bounded timeout (default `8000ms`).
   - `probe()` MUST NEVER make paid LLM inference calls.
   - All captured stdout/stderr/metadata MUST pass through `src/redact.mjs` before touching disk or stdout.
4. **No Blind Auto-Approve (Least Privilege & Approval Envelope)**
   - When `readOnly === true` (e.g., `stage === "review"`), the driver MUST enforce the CLI's read-only/plan sandbox (`--sandbox read-only`, `--permission-mode plan`, etc.).
   - Implementers run inside workspace-scoped write sandboxes — never global/unrestricted auto-approve for external side effects (`git push`, deploy, prod DB writes).
5. **Non-Invasive Runtime**
   - Never mutate user global CLI config directories (`~/.codex/`, `~/.claude/`, `~/.dsh/`).
   - Never silently install packages or binaries at runtime.

---

## 3. Thin Driver Interface

Each driver exports an object with 5 members:

```js
export const myAdapter = {
  kind: 'my-cli',

  /**
   * Read-only capability discovery with bounded timeout.
   * Must NEVER spend LLM tokens or read credential files.
   */
  async probe(instanceId, cfg = {}, opts = {}) {
    return {
      instance_id: instanceId,
      kind: 'my-cli',
      available: true,
      cli_version: '1.2.3',
      auth_status: 'verified_by_cli', // 'verified_by_cli' | 'configured_unverified' | 'missing'
      account_hint: cfg.label || 'my-cli',
      capabilities: {
        read_only: true,
        resume: true,
        jsonl: true,
        sandbox: 'my-sandbox'
      },
      latency_ms: 42,
      error: null
    };
  },

  /**
   * Generate a dry-run receipt without mutating repo or calling LLM APIs.
   */
  async dryRun({ instanceId, cfg, repoDir, runDir, taskFilePath, stage, readOnly, resumeSessionId, redactor }) {
    return writeDryRunReceipt(runDir, {
      instance_id: instanceId,
      kind: 'my-cli',
      stage,
      read_only: Boolean(readOnly),
      executable: cfg.executable || 'my-cli',
      args: ['...'],
      task_file: taskFilePath
    }, redactor);
  },

  /**
   * Execute the CLI with stdout/stderr streamed to runDir/stdout.log & stderr.log.
   * Writes redacted runDir/result.json and returns normalized result.
   */
  async run({ instanceId, cfg, repoDir, runDir, taskFilePath, stage, readOnly, resumeSessionId, timeoutSec, redactor, startedAt, onSessionStarted }) {
    return writeRunResult(runDir, {
      instance_id: instanceId,
      kind: 'my-cli',
      stage,
      read_only: Boolean(readOnly),
      status: 'completed', // 'completed' | 'failed' | 'infra_error' | 'host_action_required' | 'interrupted'
      exit_code: 0,
      elapsed_seconds: 12.3,
      session_id: 'optional-native-session-id',
      usage: { input_tokens: 120, output_tokens: 15 }, // null when no counters were reported
      final_md: null,      // path to the final Markdown message, when available
      infra_error: null   // See Infrastructure Error Normalization
    }, redactor);
  }
};
```

### Usage reporting

Keep the original counters in the run receipt. For ACP use the optional prompt response usage only. Context occupancy from a session update cannot measure billed input. Auto and ACP keep only recognized, nonnegative integer counters. Missing counters remain unknown. DSH sums per-message counters and flags fields reported by only some messages.

The `dispatch_finished` event carries a compact `token_usage` snapshot for the progress report. Evidence can also use older run receipts. Both reports treat Codex, native agy and ACP session totals as cumulative and compare snapshots only within the same package, role, instance and session. A requested resume without a matching baseline cannot establish an increment. Codex non-cached input is the input increment less the cache-read increment. The reports keep other providers' input conventions separate.

### Dispatch state and resume

Each package keeps implementation and review sessions separate. After a valid dispatched review, a closure review can reuse that reviewer's session. A repair or approved continuation can reuse the developer's session. The adapter, configured instance and model, executable, arguments, repository, package and role must still match. The saved identity compares declared settings only. A provider's `default` model can change without a configuration change. Start fresh when identity is uncertain.

Automatic reuse applies to Codex and Claude, resumable ACP registrations, DSH implementation and custom commands with a `{{session_id}}` resume argument (plus read-only arguments for review). Disable per instance with `auto_resume: false`. A custom task file, ephemeral sessions and full repeat reviews start fresh by default. Pass `--fresh` for one invocation, including both preview and dispatch when checking a fresh run. It conflicts with `--resume`. A known cross-role or cross-package session ID is rejected. The caller must verify ownership of an explicit ID the workspace has never seen. Missing saved IDs allow a fresh session. A recognized rejection of a missing native session before a turn starts returns `resume_unavailable` without charging a round or silently replaying the request.

Codex, Claude and ACP agents with a selectable reasoning level accept an optional `reasoning_effort_by_stage` map per executor. Keys are `implement`, `repair`, `review`, `recheck` (non-divergent closure only), and `high_risk`. A high-risk package uses only `high_risk` or the existing instance setting. Other absent keys also fall back to the instance setting. Use values supported by that tool and model. Codex receives `model_reasoning_effort` and Claude receives `--effort` when using the map. Keep conflicting options out of `extra_args`. Preview and live dispatch use the same selection. Changing effort alone does not change the session identity.

Dry-run dispatch persists `prepared_run` with `run_id`, `run_dir`, `task_file`, `stage`, `instance` and a `fingerprint` of the package and task inputs. Live dispatch for the same stage and instance reuses the directory. A changed fingerprint regenerates the generated task in place. Each invocation honors its explicit `--task-file`.

For each live external dispatch, the driver resolves the executable and provides its version probe arguments through `resolveCommand()`. The probe runs once before dispatch with `probe.timeout_ms` (8000 ms by default). It uses the same local, read-only arguments as `probe()` uses for version discovery. These are usually `--version`, with `probe_args` available for `custom-cmd` and DSH wrappers. The first output line becomes `executor_version`. A failed or empty probe records `null` and dispatch continues. `dispatch_started` and `result.json` store `executable_path` and `executor_version`. State retains the last observation as `executors_seen[instance] = { path, version, at }`. A different path or version produces an `executor_version_changed` event with both observations, a dispatch warning, and an entry in the evidence pack. The final implementer's version comes from the dispatch that completed implementation.

Before calling `run()`, the CLI consumes `prepared_run` and atomically saves `inflight_run` with the run identifiers, stage, executor instance and start time. `grow-loop status` shows the record. Codex uses `runAdapterProcess({ onStdoutLine })` to read complete stdout lines as they arrive, calls the synchronous `onSessionStarted(threadId)` on `thread.started`, and still parses the full JSONL log for the final result. The CLI immediately persists the ID to `inflight_run` and updates `last_session_id` when the executor still matches the pack's active instance and the route has not changed. `grow-loop dispatch --resume` uses a compatible saved session for the same stage and instance. An explicit `--resume <session-id>` supplies the native ID directly. External runs clear `inflight_run` on exit. An interrupted Codex process leaves the pack available to resume. This includes a nonzero exit after `thread.started` without a signal, terminal event or final message, which can occur when the process is terminated on Windows.

The `self` adapter receives the same start time and returns `host_action_required`. Its `inflight_run` stays open until `grow-loop record implement` or a valid `grow-loop record review --report <report.md>`. Both commands accept optional `--executor-tool`, `--executor-model` and `--executor-effort`. Recording completion updates `result.json` and the event log with the executor details and `elapsed_seconds`. Evidence includes that time and the final implementer's tool and model per pack.

### Git checkpoints

See the coordinator protocol for the [external commit gate](../SKILL.md#step-7--check-external-commits-before-local-closure) and [local commit registration](../SKILL.md#step-8--commit-locally-and-generate-evidence).

### Closing review reports

A completed review adapter can return the path to its final message as `final_md`. `grow-loop dispatch --stage review` reads that file, records the verdict and findings, and uses the dispatched instance and its configured `model` as the reviewer identity. For an adapter without `final_md`, save the same report and run `grow-loop record review --report <report.md> --reviewer <instance>`. A report without `--reviewer` is recorded as `self`. The reviewer must not be `self` (or any instance of kind `self`), must not be one of the package's implementers, and must have a `model` in its executor entry; otherwise the report is refused without using a review, and a review dispatch pauses at `REVIEWER_INVALID` before anything runs. `grow-loop probe` lists a configured reviewer that fails these checks under `review_warnings`.

Write one standalone `VERDICT: PASS` or `VERDICT: FAIL` line. Surrounding whitespace and whole-line Markdown bold are allowed. Follow it with exactly one fenced `json` block.

````markdown
VERDICT: PASS

```json
{
  "verdict": "pass",
  "summary": "The package meets its acceptance criteria.",
  "findings": [
    {
      "severity": "LOW",
      "title": "Clarify the retry log",
      "locator": "src/retry.mjs#scheduleRetry",
      "detail": "Include the attempt number in the log.",
      "rule": "Include the attempt number when logging retries."
    }
  ],
  "acceptance": [
    { "id": "AC1", "result": "pass", "evidence": "npm test 最后一行 ok 12" }
  ]
}
```
````

The JSON `verdict` must agree with the standalone line. `findings` must be an array and can be empty. Each finding requires a non-empty `title` and one of `BLOCKER`, `HIGH`, `MEDIUM`, or `LOW`. Two different problems take two different titles: a later review answers them by title. Severity is case-insensitive. Use `FAIL` when at least one finding matches `review.blocking_severities` in the workspace configuration, and `PASS` otherwise. The default blocking severities are `BLOCKER` and `HIGH`. The CLI uses the same configuration to build the review task, validate the report, and route the findings. `summary`, `locator`, `detail`, and `rule` are strings when supplied. A blocking finding's `rule` says what to do next time and becomes a project lesson card. Leave it empty for a one-off bug.

`acceptance` gives one entry for each of the package's acceptance criteria that is not left to the human: `id` (such as `AC1`), `result` of `pass`, `fail` or `no_evidence`, and `evidence` and `note` strings; a `pass` must say in `evidence` where it was checked. A missing criterion, a repeated one, a pass without evidence, or a criterion the package does not have makes the report invalid. `fail` and `no_evidence` become blocking findings (`AC2 没交证据`, `AC2 没过`) whatever the verdict and the blocking severities say, and a `FAIL` resting on them alone is valid. The reviewer's model on record is the one registered in its executor entry; a report claiming another model is refused. When a package has criteria for the reviewer, results are recorded only from a report; `record review --verdict` is refused. A review after the first also gives `prior`: one entry for each problem the last review left (its blocking findings other than criteria, and the items to fix in the round), with `title` as the review brief's example gives it (two problems with one title carry their location, as in `Lost write（src/a.mjs）`), `result` of `fixed` or `open`, and an optional `note`. While such problems are left, `record review --verdict` is refused. A missing, repeated or unknown title makes the report invalid. An `open` blocking finding blocks again, and a `FAIL` resting on it alone is valid. A trade-off for the human goes in `choices`, not in `findings`: each entry has `title`, `detail` (why the human should decide), `options` (two or three `{ "id", "label" }`; ids are lower-case letters, digits, `-` or `_`, start with a letter or digit, are unique, and are never `other` or `abort`), `recommended` (the option the reviewer suggests) and, when it can be told, `current` (the option the code follows now). A choice with too few or too many options, an empty detail, no recommendation, or a `current` or `recommended` outside its options makes the report invalid. Upper-case ids are read as lower case. A hand-written criterion without an `AC1 · ` prefix, or repeating an ID used before it, gets the lowest `ACn` no other criterion uses, in order; the task briefs show each criterion with its ID.

If the file is unreadable or the report is invalid, dispatch prints the report path and errors with the applicable line, column, finding number, or field. It logs `review_report_invalid`, exits nonzero, and leaves the package in `REVIEW` without consuming a review round. Submit a corrected report or rerun the review. Adapter execution failures and infrastructure errors follow their existing handling.

---

## 4. Infrastructure Error Normalization

Drivers check executable availability before launching the CLI and use `classifyInfraError(exitCode, stdoutTail, stderrTail, timedOut)` for process failures.

| `infra_error` | Trigger Signals | Consumes Repair Budget? |
|---|---|---|
| `INFRA_EXECUTABLE_NOT_FOUND` | The executable cannot be located before launch | **NO** |
| `INFRA_QUOTA` | HTTP `429`, `rate_limit`, `quota_exhausted`, `insufficient_quota`, `too many requests` | **NO** |
| `INFRA_AUTH` | HTTP `401`/`403`, `unauthenticated`, `not logged in`, `auth failed`, `invalid api key` | **NO** |
| `INFRA_TIMEOUT` | Process exceeded `timeout_sec` and was terminated | **NO** |
| `INFRA_CLI_CRASH` | `ENOENT`, `command not found`, Windows `0xC0000142` | **NO** |

Any normalized `infra_error` guarantees the pack's `tier1_repairs` and `tier2_repairs` counters stay untouched.

---

## 5. Built-In Adapters

| `kind` | Target CLI | Read-Only Review Mode | Session Resume | Final Markdown |
|---|---|---|---|---|
| `self` | Current host harness (Codex / Antigravity / Claude / Cursor) | Coordinated by host | Host session | Submitted by the host |
| `codex` | OpenAI Codex CLI (`codex exec`) | `--sandbox read-only` | `resume <id>` | `final_md` from `--output-last-message` |
| `claude` | Claude Code CLI (`claude -p`) | `--permission-mode plan` | `--resume <id>` | `final_md` from the last `result` event with a string reply |
| `dsh` | DeepSeek Harness (`dsh` or custom wrapper) | Prompt + wrapper enforced | `--session-id <id>` (wrapper uses `--resume <id>`) | — |
| `acp` | Locally registered ACP v1 stdio program | Explicit opt-in and negotiated read-only mode | Advertised `session/resume` or `session/load` | Current assistant chunks on `end_turn` |
| `custom-cmd` | Any custom CLI via `args` / `read_only_args` / `resume_args`, with `{{model}}` substitution | `read_only_args` | `{{session_id}}` from `session_id_pattern` | `final_md` from `final_file` or stdout |
