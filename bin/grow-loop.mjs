#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { workspaceLock } from '../src/workspace-lock.mjs';
import { collectLogs, markDispatchLogs, maintainLogs } from '../src/log-gc.mjs';

import {
  addScopeTodos,
  appendEvent,
  checkManifest,
  createInitialState,
  ensureDir,
  ensureGitignoreEntry,
  expandPackScope,
  getStatePaths,
  invalidateSession,
  loadWorkspace,
  ManifestChangedError,
  readJsonSafe,
  readManifest,
  rememberSession,
  resolveStateDir,
  saveState,
  validateDecisions,
  writeJsonAtomic,
  writeManifestWithReason,
  writePackDefinition
} from '../src/state.mjs';
import {
  buildNextDirective,
  getBudgets,
  getPackDef,
  getRepairRounds,
  getTierReviews,
  isClosureReview,
  pauseForReviewer,
  priorReviewItems,
  recordCommitOutcome,
  recordExternalCompletion,
  recordInfraFailure,
  recordImplementOutcome,
  recordReviewOutcome,
  recordVerifyOutcome,
  requireHandoffPreflight,
  requirePackFields,
  resolveTierInstance,
  resumeFromGate,
  reviewerProblem,
  startOrAdvanceActivePack,
  withdrawFinding
} from '../src/router.mjs';
import { describeToolFailure, EXECUTABLE_NOT_FOUND, reportsToolProblem, SOFT_INFRA_ERRORS, TOOL_REPORTED_ERROR, TOOL_SILENT_EXIT } from '../src/adapters/base.mjs';
import { getAdapter } from '../src/adapters/index.mjs';
import { programIdentity } from '../src/registry.mjs';
import { agentCommand } from '../src/agents.mjs';
import { agentInfo } from '../src/run-agent.mjs';
import { identifyHost } from '../src/host.mjs';
import { discoverInstalled } from '../src/discovery.mjs';
import { probeAllInstances, probeDispatchVersion, probeLocalReview } from '../src/probe.mjs';
import { buildTaskPrompt, completionSections, isScopeDirectory, parseCompletionNote, parseImplementBlockedReason, parseOutOfScopeItems, TASK_BRIEF_FORMAT, taskBriefWarnings } from '../src/task-builder.mjs';
import { addProjectCard, describeCard, disableCard, legacyLessonNotice, loadCards, relatedProjectCards, selectCards, shareCard, textBlock } from '../src/lesson-cards.mjs';
import { generateEvidencePack } from '../src/evidence.mjs';
import { buildProgressReport } from '../src/report.mjs';
import { tokenSnapshot } from '../src/token-usage.mjs';
import { buildRedactor } from '../src/redact.mjs';
import { buildEnvironment, getVerificationCommands, recordVerificationBaseline, runVerification } from '../src/verify.mjs';
import { executorForPhase, sessionPlan } from '../src/dispatch-policy.mjs';
import { parseReviewReport } from '../src/review-report.mjs';
import { reviewedAcceptance } from '../src/acceptance.mjs';
import { ALLOWED_GATE_REASONS } from '../src/gate.mjs';
import { checkExternalCommits, readGitHeadCommit } from '../src/git-watch.mjs';
import { packFillSteps, packNeeds, readHandoff, sameCoreIdeas } from '../src/handoff.mjs';
import { packDependencies, validateDependencies } from '../src/schedule.mjs';
import { acknowledgeManifest, answerQuestion, buildQuestion, buildShellStatus, dispatchStillRunning } from '../src/shell-api.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version;

function parseArgs(argv) {
  const positionals = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const equals = tok.indexOf('=');
      const key = tok.slice(2, equals === -1 ? undefined : equals);
      const next = argv[i + 1];
      let value = true;
      if (equals !== -1) {
        value = tok.slice(equals + 1);
      } else if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i++;
      }
      if (key === 'add') {
        (flags.add ??= []).push(value);
      } else {
        flags[key] = value;
      }
    } else {
      positionals.push(tok);
    }
  }
  return { positionals, flags };
}

function outJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function printHelp() {
  process.stdout.write(`grow-loop v${PKG_VERSION} — Harness-agnostic multi-package delivery loop

Usage:
  grow-loop init      [--repo <dir>] [--state-dir <dir>] [--profile standard-test|live-smoke] [--manifest <file> | --handoff <file>] [--project <name>] [--no-gitignore] [--force]
  grow-loop import    --handoff <file> --reason "<text>" [--repo <dir>] [--state-dir <dir>]
  grow-loop ideas     --handoff <file> --reason "<人的原话>" [--repo <dir>] [--state-dir <dir>]
  grow-loop probe     [--repo <dir>] [--state-dir <dir>] [--timeout <ms>]
  grow-loop agents available
  grow-loop use       [--tier1 <tool>] [--tier2 <tool>] [--reviewer <tool>] [--host <tool>]
  grow-loop agents list
  grow-loop agents add <id> <absolute-file> [--acp] [--review] [--replace] [-- args...]
  grow-loop agents check <id>
  grow-loop agents remove <id>
  grow-loop probe --local [--host <tool>] [--host-instance <id>] [--host-model <model>] [--timeout <ms>] [--request <id> --reviewer <tool> [--instance <id>] [--reviewer-model <model>] [--reuse <fingerprint>]]
  grow-loop status    [--format shell] [--repo <dir>] [--state-dir <dir>]
  grow-loop answer    --question <id> --option <id> [--text "<text>"] [--repo <dir>] [--state-dir <dir>]
  grow-loop manifest-ack --reason "<text>" [--repo <dir>] [--state-dir <dir>]
  grow-loop pack insert --file <pack.json> (--after <ID> | --before <ID>) --reason "<text>"
  grow-loop pack tier --id <ID> --tier tier1|tier2 --reason "<text>"
  grow-loop pack scope --id <ID> --add <file>[,<file>...] --reason "<text>" [--todo <ID>]
  grow-loop forward --to <ID> (--text "<text>" | --todo <ID>) --reason "<text>" [--from <ID>]
  grow-loop todo add --pack <ID> --text "<text>" --reason "<text>"
  grow-loop todo list
  grow-loop todo dismiss --todo <ID> --reason "<text>"
  grow-loop lesson add --title "<什么情况>" --do "<要怎么做>" --why "<为什么>" [--files a,b] [--tags a,b] [--tool <tool>] [--for dev,review] --human "<人的原话>"
  grow-loop lesson disable --id <ID> --reason "<text>"
  grow-loop lesson share --id <ID> --human "<人的原话>"
  grow-loop lesson list
  grow-loop next      [--repo <dir>] [--state-dir <dir>]
  grow-loop dispatch  [--repo <dir>] [--state-dir <dir>] [--stage implement|review] [--host <tool>] [--dry-run] [--resume [<session-id>] | --fresh] [--task-file <path>]
  grow-loop verify    [--repo <dir>] [--state-dir <dir>] [--pack <id>] [--timeout <sec>] [--mark-env "<reason>" | --record-baseline]
  grow-loop record    <implement|verify|review|commit|external> [flags]
  grow-loop record implement (--passed [--note-file <final.md>] | --blocked "<reason>") [--executor-tool <tool>] [--executor-model <model>] [--executor-effort <effort>]
  grow-loop record review --report <report.md> [--reviewer <instance>] [--executor-tool <tool>] [--executor-model <model>] [--executor-effort <effort>]
  grow-loop record external --pack <ID> --note "<what was completed outside the loop>"
  grow-loop review withdraw --finding <n> --reason "<text>" (--missing-locator | --diff-quote <file>) [--pack <ID>]
  grow-loop resume    [--decision "<text>"] [--action approve|repair|continue|retry|commit|switch_instance|expand|revert|ignore|abort] [--instance <id>]
  grow-loop evidence  [--repo <dir>] [--state-dir <dir>] [--out <path>]
  grow-loop gc        (--dry-run | --logs-only) [--repo <dir>] [--state-dir <dir>]
  grow-loop report    [--brief] [--repo <dir>] [--state-dir <dir>]

State directory: --state-dir > GROW_LOOP_STATE_DIR > existing <repo>/.loop/ > ~/.grow/workspaces/ (new projects)
To replace an existing manifest and reset workspace state, use grow-loop init --force with --manifest <file> or --handoff <file>.
`);
}

function cmdInit(flags) {
  const repoDir = path.resolve(flags.repo || process.cwd());
  const stateDir = resolveStateDir(repoDir, flags['state-dir']);
  const profileName = String(flags.profile || 'standard-test');
  const profilePath = path.join(PKG_ROOT, 'profiles', `${profileName}.json`);

  if (!fs.existsSync(profilePath)) {
    throw new Error(`Unknown profile "${profileName}". Available: standard-test, live-smoke`);
  }
  const sourceFlag = flags.handoff === undefined ? 'manifest' : chooseFlag(flags, 'manifest', 'handoff');
  const sourceFile = flags[sourceFlag];
  if (sourceFile !== undefined && (typeof sourceFile !== 'string' || !sourceFile.trim())) {
    throw new Error(`Specify a file with --${sourceFlag}.`);
  }

  const paths = getStatePaths(stateDir);
  const profileTemplate = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const replaceManifest = Boolean(flags.force && sourceFile);
  let existingConfig;
  if (!replaceManifest) {
    try {
      existingConfig = readJsonSafe(paths.configPath);
    } catch (error) {
      // Preserve an existing config, even if it cannot provide redaction settings.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  // Input errors print before any config is written, so they follow the config still in effect.
  // A replacement never depends on the old config, so an unreadable one falls back to the profile.
  let inputRedactor;
  try {
    const current = replaceManifest ? readJsonSafe(paths.configPath) : existingConfig;
    inputRedactor = buildRedactor((current || profileTemplate)?.redaction?.extra_patterns || []);
  } catch {
    inputRedactor = buildRedactor(profileTemplate?.redaction?.extra_patterns || []);
  }

  let manifest = replaceManifest ? null : readManifest(paths.manifestPath);
  if (manifest) {
    const { pending } = checkManifest(paths, manifest, existingConfig || profileTemplate, { allowPendingManifest: true });
    const replaceCommand = `grow-loop init --force --${sourceFlag} <file>`;
    if (pending) {
      if (sourceFile) pending.replace_command = replaceCommand;
      throw new ManifestChangedError(pending);
    }
    if (sourceFile) {
      throw new Error(`A workspace manifest already exists. Use "${replaceCommand}" to replace it and reset workspace state.`);
    }
  }

  const writeManifest = !manifest;
  if (writeManifest) {
    if (sourceFlag === 'handoff') {
      manifest = readHandoff(path.resolve(sourceFile), [], inputRedactor);
    } else if (sourceFile) {
      manifest = readManifest(path.resolve(sourceFile));
      if (!manifest) throw new Error('--manifest must point to a grow-loop JSON manifest.');
      validateDecisions(manifest, inputRedactor);
    } else {
      manifest = { project: flags.project || path.basename(repoDir), upstream_source: flags.upstream || null, packs: [] };
    }
  }

  const existingState = flags.force ? null : readJsonSafe(paths.statePath);
  // A rebuilt state forgets earlier commits, so a kept manifest must stand on its own too.
  if (writeManifest || !existingState) validateDependencies(manifest, existingState?.packs, inputRedactor);
  if (fs.existsSync(paths.statePath)) maintainLogs(flags, false, manifest);
  if (!fs.existsSync(paths.configPath) || flags.force) {
    writeJsonAtomic(paths.configPath, profileTemplate);
  }
  if (writeManifest) writeJsonAtomic(paths.manifestPath, manifest);

  if (!existingState) {
    saveState(stateDir, createInitialState(repoDir, stateDir, profileName, manifest));
  }
  if (writeManifest || !fs.existsSync(paths.manifestSnapshotPath)) {
    writeJsonAtomic(paths.manifestSnapshotPath, manifest);
  }

  const gitignoreResult = flags['no-gitignore'] || (!flags['state-dir'] && !process.env.GROW_LOOP_STATE_DIR)
    ? { updated: false, reason: 'skipped_by_flag' }
    : ensureGitignoreEntry(repoDir, stateDir);

  appendEvent(stateDir, flags.force ? profileTemplate : existingConfig || profileTemplate, {
    type: 'loop_initialized',
    profile: profileName,
    state_dir: stateDir,
    gitignore: gitignoreResult
  });

  const handoff = sourceFlag === 'handoff' ? summarizeHandoff(manifest.packs, profileTemplate, repoDir) : null;
  outJson({
    ok: true,
    repo_dir: repoDir,
    state_dir: stateDir,
    profile: profileName,
    gitignore: gitignoreResult,
    files: {
      config: paths.configPath,
      manifest: paths.manifestPath,
      state: paths.statePath
    },
    ...(handoff && { imported_packs: handoff.imported_packs }),
    next_steps: [
      `Review ${paths.configPath} to map tier1 / tier2 / reviewer instances and verify commands.`,
      ...(handoff?.next_steps ?? []),
      ...((manifest.packs || []).length ? [] : [
        `Add your work packages to ${paths.manifestPath}, then run: grow-loop manifest-ack --reason "<reason>"`
      ]),
      'Run: grow-loop probe',
      'Run: grow-loop next'
    ]
  });
}

function summarizeHandoff(packs, config, repoDir) {
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const importedPacks = packs.map((pack) => ({ id: redactor.redactString(pack.id), needs: packNeeds(pack, repoDir) }));
  const needs = importedPacks.flatMap((pack) => pack.needs);
  return { imported_packs: importedPacks, next_steps: needs.length ? packFillSteps(needs) : [] };
}

function cmdImport(flags) {
  if (flags.manifest !== undefined) throw new Error('Use --handoff with grow-loop import.');
  const file = requireText(flags.handoff, 'handoff');
  const reason = requireText(flags.reason, 'reason');
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const existingIds = new Set(ctx.state.pack_order);
  for (const pack of Object.values(ctx.state.packs)) {
    if (pack.status === 'COMMITTED') existingIds.add(pack.id);
  }
  const imported = readHandoff(path.resolve(file), existingIds, buildRedactor(ctx.config?.redaction?.extra_patterns || []));
  const summary = summarizeHandoff(imported.packs, ctx.config, ctx.state.repo_dir);
  const duplicateIndex = imported.packs.findIndex(({ id }) => Object.hasOwn(ctx.state.packs, id));
  if (duplicateIndex !== -1) {
    throw new Error(`Pack ${summary.imported_packs[duplicateIndex].id} already exists.`);
  }
  const manifest = { ...ctx.manifest, packs: [...ctx.manifest.packs, ...imported.packs] };
  maintainLogs(flags, false, manifest);
  writeManifestWithReason(ctx, manifest, reason, 'handoff_import');
  // New packs keep the workspace's core ideas; changing them takes the human's words.
  const ideasDiffer = imported.core_ideas && !sameCoreIdeas(ctx.manifest.core_ideas, imported.core_ideas);
  outJson({
    ok: true, ...summary, next_steps: [...summary.next_steps, 'Run: grow-loop next'],
    ...(ideasDiffer && { warnings: ['这份清单里的核心想法跟现在用的不一样，这次没有换。要换就跑 grow-loop ideas --handoff <清单> --reason "<人的原话>"。'] })
  });
}

// Replace the core ideas from a re-exported plan, with the human's words; later briefs use the new ones.
function cmdIdeas(flags) {
  const file = requireText(flags.handoff, 'handoff');
  const reason = requireText(flags.reason, 'reason');
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  const incoming = readHandoff(path.resolve(file), Object.keys(ctx.state.packs), redactor).core_ideas;
  if (!incoming) throw new Error('这份清单里没有核心想法（core_ideas）。先在 grow-me 方案里写好再导出。');
  const current = ctx.manifest.core_ideas ?? null;
  if (sameCoreIdeas(current, incoming)) {
    outJson({ ok: true, changed: false, version: current.version ?? 1, message: '核心想法跟现在用的一样，没有换。' });
    return;
  }
  const next = {
    ...incoming, version: (current?.version ?? 0) + 1, changed_at: new Date().toISOString(), reason: redactor.redactString(reason),
    // The lines before the change, so the report can say what went out and what came in.
    previous_items: current ? current.items.map(({ text }) => text) : []
  };
  writeManifestWithReason(ctx, { ...ctx.manifest, core_ideas: next }, reason, 'core_ideas_change');
  appendEvent(ctx.stateDir, ctx.config, {
    type: 'core_ideas_changed', from_version: current?.version ?? null, to_version: next.version, reason: next.reason
  });
  outJson({ ok: true, changed: true, version: next.version, confirmed: next.confirmed, items: next.items.map(({ text }) => text) });
}

async function checkIndependent(info, flags, root) {
  const discovered = discoverInstalled();
  const { host } = await identifyHost({ discovered });
  const tool = host.tool || (typeof flags.host === 'string' && (await identifyHost({ host: flags.host, discovered })).host.tool);
  if (!tool) throw Error('请确认当前助手，用 --host 指定后再选审查员。');
  const key = programIdentity(info.exe);
  const hostFile = agentInfo(tool, root)?.exe ?? discovered.find(d => d.tool === tool)?.file;
  if (tool === info.tool || key && key === programIdentity(hostFile))
    throw Error('请排除当前助手，选择其他工具审查。');
}

// Only record the person's choices. Do not start agents or change existing custom executors.
async function cmdUse(flags) {
  const { config, paths, state } = loadWorkspace(flags.repo, flags['state-dir']);
  if (Object.values(state.packs).some(pack => pack.inflight_run)) throw Error('有派单正在进行，请等它结束再更换工具。');
  const roles = ['tier1', 'tier2', 'reviewer'].filter(role => flags[role] !== undefined);
  if (!roles.length) throw Error('请指定 --tier1、--tier2 或 --reviewer。');
  const selected = {};
  for (const role of roles) {
    const tool = flags[role];
    const info = agentInfo(tool, state.repo_dir);
    if (!info) throw Error('未找到所选工具，请运行 agents available 核对。');
    if (role === 'reviewer') {
      if (!info.review) throw Error('所选工具没有独立只读授权。');
      await checkIndependent(info, flags, state.repo_dir);
    }
    const name = 'local-' + tool;
    const previous = config.executors[name];
    if (previous && previous.local_tool !== tool) throw Error('已有同名执行器，请保留原配置并改用其他名称。');
    const kind = ['codex', 'claude'].includes(tool) ? tool : 'auto';
    config.executors[name] = { ...previous, kind, local_tool: tool, model: previous?.model || 'default',
      ...(kind === 'auto' && { agent: tool }), agent_fingerprint: info.fingerprint };
    config.routing[role] = name;
    selected[role] = tool;
  }
  const { tier1, tier2, reviewer } = config.routing;
  const identity = name => {
    const cfg = config.executors[name];
    return cfg && programIdentity(getAdapter(cfg.kind).resolveCommand?.(cfg, state.repo_dir)?.cmd);
  };
  if (reviewer && reviewer !== 'self') {
    const key = identity(reviewer);
    if ([tier1, tier2].some(name => name === reviewer || key && key === identity(name)))
      throw Error('同一工具不能既开发又审查，请另选审查员。');
  }
  writeJsonAtomic(paths.configPath, config);
  outJson({ selected, dispatched: false });
}

async function cmdProbe(flags) {
  if (flags.local !== undefined) {
    if (flags.local !== true) throw new Error('请单独使用 --local。');
    const allowed = ['local', 'host', 'host-instance', 'host-model', 'request', 'reviewer', 'instance', 'reviewer-model', 'reuse', 'timeout'];
    if (Object.keys(flags).some((key) => !allowed.includes(key))) throw new Error('本机探测只接受 probe --local 列出的选项。');
    const result = await probeLocalReview({
      host: flags.host, hostInstance: flags['host-instance'], hostModel: flags['host-model'],
      request: flags.request, reviewer: flags.reviewer, instance: flags.instance,
      reviewerModel: flags['reviewer-model'], reuse: flags.reuse,
      timeoutMs: flags.timeout === undefined ? undefined : Number(String(flags.timeout))
    });
    outJson(result);
    return;
  }
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const report = await probeAllInstances(ctx, {
    timeoutMs: flags.timeout ? Number(flags.timeout) : undefined
  });
  outJson(report);
}

function cmdStatus(flags) {
  if (flags.format !== undefined && flags.format !== 'shell') throw new Error('Use --format shell, or omit --format.');
  const ctx = loadWorkspace(flags.repo, flags['state-dir'], { allowPendingManifest: true, readOnly: true });
  if (flags.format === 'shell') {
    outJson(buildShellStatus(ctx));
    return;
  }
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  const packDefs = new Map(ctx.manifest.packs.map((pack) => [pack.id, pack]));
  const summary = ctx.state.pack_order.map((id) => {
    const p = ctx.state.packs[id];
    const needs = p.status === 'PENDING' ? packNeeds(packDefs.get(id), ctx.state.repo_dir) : [];
    return {
      id: p.id,
      title: p.title,
      status: p.status,
      tier: p.current_tier,
      instance: p.active_instance,
      repairs: `${p.tier1_repairs}/${p.tier2_repairs}`,
      reviews: p.review_rounds,
      tier_reviews: `${getTierReviews(p, 'tier1')}/${getTierReviews(p, 'tier2')}`,
      infra_failures: p.infra_failures,
      inflight_run: redactor.redactValue(p.inflight_run ?? null),
      commit: p.commit?.sha?.slice(0, 9) || null,
      completed_externally: p.completed_externally ?? null,
      gate: p.gate?.reason || null,
      ...(needs.length && { needs })
    };
  });
  outJson({
    loop_status: ctx.state.loop_status,
    profile: ctx.state.profile,
    state_dir: ctx.stateDir,
    active_pack_id: ctx.state.active_pack_id,
    packs: summary,
    open_todos: (ctx.state.todos || []).filter((todo) => todo.status === 'open'),
    ...lessonWarnings(ctx),
    ...(ctx.manifestChange ? { manifest_change_pending: ctx.manifestChange } : {})
  });
}

function cmdManifestAck(flags) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir'], { allowPendingManifest: true });
  outJson(acknowledgeManifest(ctx, flags.reason));
}

function cmdAnswer(flags) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir'], { allowPendingManifest: true });
  outJson(answerQuestion(ctx, {
    id: requireText(flags.question, 'question'),
    optionId: requireText(flags.option, 'option'),
    text: flags.text
  }));
}

function requireText(value, flag) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Specify a non-empty --${flag}.`);
  return value.trim();
}

function chooseFlag(flags, first, second) {
  if ((flags[first] === undefined) === (flags[second] === undefined)) {
    throw new Error(`Specify exactly one of --${first} or --${second}.`);
  }
  return flags[first] === undefined ? second : first;
}

function requireUncommittedPack(ctx, value, flag) {
  const id = requireText(value, flag);
  const packDef = getPackDef(ctx.manifest, id);
  if (!packDef) throw new Error(`Pack "${id}" not found in the manifest.`);
  if (ctx.state.packs[id].status === 'COMMITTED') throw new Error(`Pack ${id} is already committed.`);
  return packDef;
}

function requireOpenTodo(ctx, value) {
  const id = requireText(value, 'todo');
  const todo = (ctx.state.todos || []).find((entry) => entry.id === id);
  if (!todo) throw new Error(`Todo "${id}" not found.`);
  if (todo.status !== 'open') throw new Error(`Todo ${id} is already ${todo.status}.`);
  return todo;
}

function cmdPackInsert(ctx, flags, reason) {
  const position = chooseFlag(flags, 'after', 'before');
  const anchorId = requireText(flags[position], position);
  const anchorIndex = ctx.manifest.packs.findIndex((pack) => pack.id === anchorId);
  if (anchorIndex === -1) throw new Error(`Pack "${anchorId}" not found in the manifest.`);
  if (position === 'before' && ctx.state.packs[anchorId].status !== 'PENDING') {
    throw new Error(`Cannot insert before ${anchorId}: it has already started or is committed. Use --after ${anchorId}.`);
  }

  const file = requireText(flags.file, 'file');
  let newPack;
  try {
    newPack = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('--file must point to an existing pack JSON file.');
    if (error instanceof SyntaxError) throw new Error('--file must contain valid pack JSON.');
    throw error;
  }
  if (typeof newPack?.id !== 'string' || !newPack.id.trim()) {
    throw new Error('--file must contain one pack object with a non-empty id.');
  }
  if (Object.hasOwn(ctx.state.packs, newPack.id)) throw new Error(`Pack ${newPack.id} already exists.`);
  if (position === 'after' && !Object.hasOwn(newPack, 'depends_on')) newPack.depends_on = [anchorId];

  const index = anchorIndex + (position === 'after' ? 1 : 0);
  // Dependencies may point anywhere in the manifest; the manifest write rejects unknown IDs and cycles.
  if (Object.hasOwn(newPack, 'depends_on') && (!Array.isArray(newPack.depends_on) || newPack.depends_on.some((id) => typeof id !== 'string'))) {
    throw new Error('The inserted pack must list pack IDs in depends_on.');
  }

  const updatedDependencies = [];
  const packs = ctx.manifest.packs.map((pack) => {
    const dependsOn = packDependencies(pack);
    const rewired = position === 'before' ? pack.id === anchorId : dependsOn.includes(anchorId);
    if (!rewired || ctx.state.packs[pack.id].status === 'COMMITTED' || dependsOn.includes(newPack.id)) return pack;
    if (ctx.state.packs[pack.id].status !== 'PENDING') {
      throw new Error(`Cannot make ${pack.id} wait for the inserted pack. Use --after ${pack.id}.`);
    }
    updatedDependencies.push(pack.id);
    return { ...pack, depends_on: [...dependsOn, newPack.id] };
  });
  // The active package keeps its place unless the rewired dependencies make it wait.
  packs.splice(index, 0, newPack);
  const details = { pack_id: newPack.id, position, anchor_id: anchorId, index, updated_dependencies: updatedDependencies };
  writeManifestWithReason(ctx, { ...ctx.manifest, packs }, reason, 'pack_insert', details);
  outJson({ ok: true, ...details });
}

function cmdPackTier(ctx, flags, reason) {
  const packDef = requireUncommittedPack(ctx, flags.id, 'id');
  const tier = flags.tier;
  if (!['tier1', 'tier2'].includes(tier)) throw new Error('Specify --tier tier1 or --tier tier2.');
  const pack = ctx.state.packs[packDef.id];
  const started = pack.status !== 'PENDING';
  const details = { tier, previous_tier: started ? pack.current_tier : packDef.tier ?? null, effective: started ? 'next_dispatch' : 'preflight' };
  if (started) {
    const instance = resolveTierInstance(ctx.config, tier);
    details.previous_instance = pack.active_instance;
    details.active_instance = instance;
    if (instance !== pack.active_instance) invalidateSession(pack);
    pack.current_tier = tier;
    pack.active_instance = instance;
    pack.escalated = true;
    const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
    pack.escalation_reason = redactor.redactString(`Manual tier change to ${tier}: ${reason}`);
    const undo = pack.last_verify?.repair_undo;
    if (undo) {
      // A later operator decision supersedes the route that verification can undo.
      Object.assign(undo.fields, {
        current_tier: pack.current_tier,
        active_instance: pack.active_instance,
        last_session_id: pack.last_session_id,
        last_session_route: pack.last_session_route,
        escalated: pack.escalated,
        escalation_reason: pack.escalation_reason
      });
    }
  }
  writePackDefinition(ctx, { ...packDef, tier }, reason, 'pack_tier', details);
  outJson({ ok: true, pack_id: packDef.id, ...details });
}

function cmdPackScope(ctx, flags, reason) {
  const packDef = requireUncommittedPack(ctx, flags.id, 'id');
  const files = (flags.add || []).flatMap((value) => requireText(value, 'add').split(',').map((file) => file.trim()));
  if (!files.length || files.some((file) => !file)) throw new Error('Specify --add with one or more non-empty file paths.');
  const directory = files.find((file) => isScopeDirectory(file, ctx.state.repo_dir));
  if (directory) {
    const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
    throw new Error(redactor.redactString(`范围里的「${directory}」是目录，请列出具体文件。`));
  }
  const todo = flags.todo === undefined ? null : requireOpenTodo(ctx, flags.todo);
  const details = {};
  if (todo) {
    todo.status = 'expanded';
    todo.target_pack_id = packDef.id;
    details.todo_id = todo.id;
    details.todo_status = todo.status;
  }
  const changes = expandPackScope(ctx, packDef, files, reason, details);
  outJson({ ok: true, pack_id: packDef.id, ...changes, ...details });
}

function cmdPack(sub, flags) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const reason = requireText(flags.reason, 'reason');
  if (sub === 'insert') cmdPackInsert(ctx, flags, reason);
  else if (sub === 'tier') cmdPackTier(ctx, flags, reason);
  else if (sub === 'scope') cmdPackScope(ctx, flags, reason);
  else throw new Error('Unknown pack subcommand. Use: insert | tier | scope.');
}

function cmdForward(flags) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const reason = requireText(flags.reason, 'reason');
  const target = requireUncommittedPack(ctx, flags.to, 'to');
  const input = chooseFlag(flags, 'text', 'todo');
  const todo = input === 'todo' ? requireOpenTodo(ctx, flags.todo) : null;
  const content = todo?.content ?? requireText(flags.text, 'text');
  const sourceId = flags.from === undefined ? todo?.pack_id ?? ctx.state.active_pack_id : requireText(flags.from, 'from');
  if (!Object.hasOwn(ctx.state.packs, sourceId)) throw new Error('Source pack not found. Specify --from <ID>.');
  if (todo && sourceId !== todo.pack_id) throw new Error(`Todo ${todo.id} is from pack ${todo.pack_id}.`);

  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  const finding = { from_pack_id: sourceId, content: redactor.redactString(content), reason: redactor.redactString(reason), at: new Date().toISOString() };
  const details = { from_pack_id: sourceId };
  if (todo) {
    todo.status = 'forwarded';
    todo.target_pack_id = target.id;
    details.todo_id = todo.id;
    details.todo_status = todo.status;
  }
  writePackDefinition(ctx, { ...target, forwarded_findings: [...(target.forwarded_findings || []), finding] }, reason, 'forward', details);
  outJson({ ok: true, to_pack_id: target.id, ...details });
}

function cmdTodo(sub, flags) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  if (sub === 'list') {
    outJson({ todos: ctx.state.todos || [] });
  } else if (sub === 'add') {
    const reason = requireText(flags.reason, 'reason');
    const packId = requireText(flags.pack, 'pack');
    if (!Object.hasOwn(ctx.state.packs, packId)) throw new Error(`Pack "${packId}" not found.`);
    const [todo] = addScopeTodos(ctx, { packId, texts: [requireText(flags.text, 'text')], reason });
    outJson({ ok: true, todo });
  } else if (sub === 'dismiss') {
    const reason = requireText(flags.reason, 'reason');
    const todo = requireOpenTodo(ctx, flags.todo);
    todo.status = 'dismissed';
    saveState(ctx.stateDir, ctx.state);
    appendEvent(ctx.stateDir, ctx.config, { type: 'todo_dismissed', todo_id: todo.id, pack_id: todo.pack_id, reason });
    outJson({ ok: true, todo });
  } else {
    throw new Error('Unknown todo subcommand. Use: add | list | dismiss.');
  }
}

function cmdNext(flags) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const directive = startOrAdvanceActivePack(ctx);
  const notice = legacyLessonNotice(ctx);
  if (notice) saveState(ctx.stateDir, ctx.state);
  const { warnings } = lessonWarnings(ctx);
  outJson({
    ...directive,
    ...(warnings && { warnings: [...(directive.warnings ?? []), ...warnings] }),
    ...(notice && { lesson_notice: notice })
  });
}

function lessonWarnings(ctx) {
  const { warnings } = loadCards(ctx);
  return warnings.length ? { warnings } : {};
}

function parseLessonList(value, name) {
  return value === undefined ? [] : requireText(value, name).split(/[,，]/).map((item) => item.trim()).filter(Boolean);
}

const LESSON_ROLES = ['dev', 'review'];

function cmdLesson(sub, flags) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir'], { allowPendingManifest: sub === 'list' });
  if (sub === 'list') {
    const { project, shared, warnings, projectRel, sharedDir } = loadCards(ctx);
    appendEvent(ctx.stateDir, ctx.config, { type: 'lesson_listed', count: project.length + shared.length });
    outJson({
      project_dir: projectRel,
      shared_dir: sharedDir,
      project: project.map(describeCard),
      shared: shared.map(describeCard),
      ...(!project.length && { project_notice: '本项目还没有卡片' }),
      ...(warnings.length && { warnings })
    });
  } else if (sub === 'add') {
    const roles = flags.for === undefined ? LESSON_ROLES : parseLessonList(flags.for, 'for');
    const unknown = roles.filter((role) => !LESSON_ROLES.includes(role));
    if (unknown.length || !roles.length) throw new Error('--for 只能写 dev、review，或者 dev,review。');
    const card = addProjectCard(ctx, {
      title: requireText(flags.title, 'title'),
      // Card sections keep the first line's indentation, which can open a code block.
      do: requireText(flags.do, 'do') && textBlock(flags.do),
      why: requireText(flags.why, 'why') && textBlock(flags.why),
      files: parseLessonList(flags.files, 'files'),
      tags: parseLessonList(flags.tags, 'tags'),
      tool: flags.tool === undefined ? null : requireText(flags.tool, 'tool').toLowerCase(),
      for: roles,
      human: requireText(flags.human, 'human'),
      source: `${ctx.state.active_pack_id ?? '项目'} · 人工记录`
    }, { pack_id: ctx.state.active_pack_id ?? null, by: 'human' });
    outJson({ ok: true, card: describeCard({ ...card, scope: 'project' }) });
  } else if (sub === 'disable') {
    const card = disableCard(ctx, requireText(flags.id, 'id'), requireText(flags.reason, 'reason'));
    outJson({ ok: true, card: describeCard(card) });
  } else if (sub === 'share') {
    // A bare --human carries no words, so it is no consent.
    const card = shareCard(ctx, requireText(flags.id, 'id'), typeof flags.human === 'string' ? flags.human : '');
    outJson({ ok: true, card: describeCard(card) });
  } else if (sub === 'confirm') {
    throw new Error('0.3.0 起没有草稿了：审查员写了「下次怎么做」就直接成卡片。要手动记一条用 grow-loop lesson add。');
  } else {
    throw new Error('Unknown lesson subcommand. Use: add | disable | share | list.');
  }
}

function recordReviewReport(ctx, { packId, reportPath, reviewer, reviewerModel, reviewRound, runId, executor, dispatch }) {
  let markdown;
  let report;
  const pack = ctx.state.packs[packId || ctx.state.active_pack_id];
  const problem = pack && reviewerProblem(ctx, pack, reviewer);
  if (problem) report = { errors: [problem] };
  try {
    markdown = fs.readFileSync(reportPath, 'utf8');
  } catch (error) {
    report = { errors: [`Report file: cannot read Markdown${error.code ? ` (${error.code})` : ''}.`] };
  }
  const acceptanceIds = reviewedAcceptance(getPackDef(ctx.manifest, packId || ctx.state.active_pack_id)).map(({ id }) => id);
  // A review after the first gives a verdict on each problem the last one left.
  const priorTitles = pack ? priorReviewItems(ctx, pack).map(({ key }) => key) : [];
  report ??= parseReviewReport(markdown, getBudgets(ctx.config).blockingSeverities,
    { acceptanceIds, priorTitles: priorTitles.length ? priorTitles : null });
  if (report.errors) {
    const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
    const invalid = {
      outcome: 'review_report_invalid',
      report_path: redactor.redactString(reportPath),
      errors: report.errors
    };
    appendEvent(ctx.stateDir, ctx.config, {
      type: invalid.outcome,
      pack_id: packId,
      reviewer,
      run_id: runId || null,
      report_path: invalid.report_path,
      errors: invalid.errors
    });
    process.exitCode = 1;
    return invalid;
  }
  return recordReviewOutcome(ctx, { ...report, packId, reportPath, reviewer, reviewerModel, reviewRound, runId, executor, dispatch });
}

function taskFingerprint(ctx, pack, packDef, stage, instanceId) {
  const { paths } = ctx;
  const inputs = {
    status: pack.status,
    tier1_repairs: pack.tier1_repairs,
    tier2_repairs: pack.tier2_repairs,
    review_rounds: pack.review_rounds,
    tier1_reviews: pack.tier1_reviews,
    tier2_reviews: pack.tier2_reviews,
    review_limits: [pack.tier1_review_limit, pack.tier2_review_limit],
    repair_limits: [pack.tier1_repair_limit, pack.tier2_repair_limit],
    current_tier: pack.current_tier,
    active_instance: pack.active_instance,
    last_verify: pack.last_verify,
    findings: pack.pending_blocking_findings,
    decisions: pack.decisions,
    continue_pending: stage === 'implement' ? pack.continue_pending : undefined,
    gates: pack.resolved_gates,
    completion_note: stage === 'review' ? pack.completion_note : undefined,
    choice_answers: pack.choice_answers,
    brief_format: TASK_BRIEF_FORMAT,
    config: ctx.config
  };
  const hash = createHash('sha256').update(JSON.stringify(inputs));
  // The cards in this brief, and for a review the cards it must not repeat: editing a card changes the brief.
  const role = stage === 'review' ? 'review' : 'dev';
  hash.update(JSON.stringify([
    selectCards(ctx, packDef, { role, instance: instanceId }).map(({ id, title, do: action, why, path: file }) => [id, title, action, why, file]),
    role === 'review' ? relatedProjectCards(ctx, packDef).map(({ id, title }) => [id, title]) : []
  ]));
  const files = [paths.manifestSnapshotPath, paths.techDebtJsonPath];
  if (stage === 'implement' && ctx.config?.verification?.baseline) files.push(paths.baselinePath);
  for (const file of files) {
    hash.update('\0');
    try {
      hash.update(fs.readFileSync(file));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return hash.digest('hex');
}

function prepareDispatch(ctx, pack, packDef, stage, instanceId, suppliedTask) {
  const prepared = pack.prepared_run;
  const reusable = prepared?.stage === stage && prepared.instance === instanceId;
  const startedAt = new Date().toISOString();
  const stamp = startedAt.replace(/[:.]/g, '-');
  const runsDir = path.join(ctx.paths.runsDir, pack.id);
  ensureDir(runsDir);
  const runDir = reusable ? prepared.run_dir
    : fs.mkdtempSync(path.join(runsDir, [stamp, stage, encodeURIComponent(instanceId), ''].join('-')));
  ensureDir(runDir);
  ensureDir(path.join(ctx.paths.artifactsDir, pack.id));
  const fingerprint = taskFingerprint(ctx, pack, packDef, stage, instanceId);
  const generatedTask = path.join(runDir, 'task.md');
  let taskFile = suppliedTask;
  if (!taskFile) {
    taskFile = reusable && prepared.task_file === generatedTask && prepared.fingerprint === fingerprint && fs.existsSync(generatedTask)
      ? generatedTask : buildTaskPrompt(ctx, { pack, packDef, stage, runDir, instance: instanceId });
  }
  // A brief someone else wrote carries no cards that grow-loop knows of.
  const lessonsUsed = suppliedTask ? null
    : selectCards(ctx, packDef, { role: stage === 'review' ? 'review' : 'dev', instance: instanceId }).map(({ id }) => id);
  return {
    run_id: path.basename(runDir), run_dir: runDir, task_file: taskFile, stage, instance: instanceId, fingerprint,
    lessons_used: lessonsUsed
  };
}

function observeExecutor(state, instance, { executable_path: file, executor_version: version }) {
  const seen = state.executors_seen ?? {};
  const previous = Object.hasOwn(seen, instance) ? seen[instance] : null;
  state.executors_seen = { ...seen, [instance]: { path: file, version, at: new Date().toISOString() } };
  if (!previous || (previous.path === file && previous.version === version)) return null;
  return { old_path: previous.path, old_version: previous.version, new_path: file, new_version: version };
}

async function cmdDispatch(flags, lock) {
  const dispatchStarted = performance.now();
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const packId = flags.pack || ctx.state.active_pack_id;
  const pack = ctx.state.packs[packId];
  const packDef = getPackDef(ctx.manifest, packId);
  if (!pack || !packDef) throw new Error(`Pack "${packId}" not found`);
  if (pack.status === 'COMMITTED') throw new Error(`Pack ${packId} is already committed.`);
  if (ctx.state.loop_status === 'ABORTED') throw new Error('The loop was aborted.');
  requireHandoffPreflight(pack, packDef, ctx);
  requirePackFields(pack, packDef, ctx);

  const stage = String(flags.stage || (pack.status === 'REVIEW' ? 'review' : 'implement')).toLowerCase();
  if (!['review', 'implement'].includes(stage)) throw new Error('Use --stage implement or review.');
  const readOnly = stage === 'review';
  const reviewRound = pack.review_rounds + 1;
  const instanceId = flags.instance || (readOnly ? resolveTierInstance(ctx.config, 'reviewer', pack)
    : pack.active_instance || resolveTierInstance(ctx.config, pack.current_tier || 'tier1'));
  const phase = readOnly ? (isClosureReview(pack, getBudgets(ctx.config)) ? 'recheck' : 'review')
    : (getRepairRounds(pack) > 0 ? 'repair' : 'implement');
  const configured = ctx.config?.executors?.[instanceId] || { kind: 'self' };
  if (configured.local_tool) {
    const info = agentInfo(configured.local_tool, ctx.state.repo_dir);
    if (!info || info.fingerprint !== configured.agent_fingerprint)
      throw Error('所选工具已更新或移动，请用 use 重新确认。');
    if (readOnly) await checkIndependent(info, flags, ctx.state.repo_dir);
  }
  const adapter = getAdapter(configured.kind || 'self');
  const instanceCfg = executorForPhase({ ...configured, kind: adapter.kind }, phase, packDef.risk);
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  const gitCheck = checkPackGit(ctx, pack, packDef, readOnly);
  if (gitCheck.action === 'PAUSE_FOR_HUMAN') {
    outJson(gitCheck);
    return;
  }
  const reviewer = readOnly ? reviewerProblem(ctx, pack, instanceId) : null;
  if (reviewer && flags.instance) throw new Error(reviewer);
  if (reviewer) {
    // A configured reviewer that does not qualify stops before anything runs; nothing is charged.
    const paused = pauseForReviewer(ctx, pack, instanceId, reviewer);
    outJson({ ...buildNextDirective(ctx, pack, packDef), transition: paused });
    return;
  }
  const inflight = pack.inflight_run;
  if (!flags['dry-run'] && dispatchStillRunning(inflight)) {
    throw new Error('This pack already has a running dispatch. Check grow-loop status.');
  }
  if (!flags['dry-run'] && inflight?.kind === 'self' && !inflight.route_changed) {
    throw new Error('This pack has a self run awaiting grow-loop record ' + inflight.stage + '.');
  }
  const warnings = taskBriefWarnings(packDef, ctx.config, ctx.state.repo_dir);
  if (adapter.kind === 'custom-cmd') {
    if (!instanceCfg.model) warnings.push('custom-cmd 未配置 model，执行记录里的模型会是空的。');
    if (!instanceCfg.session_id_pattern && Array.isArray(instanceCfg.resume_args) &&
        instanceCfg.resume_args.some((arg) => String(arg).includes('{{session_id}}'))) {
      warnings.push('custom-cmd 的 resume_args 使用了 {{session_id}}，但未配置 session_id_pattern，拿不到会话号，--resume 会开新会话。');
    }
  }
  const suppliedTask = flags['task-file'] === undefined ? null : path.resolve(requireText(flags['task-file'], 'task-file'));
  if (suppliedTask && !fs.statSync(suppliedTask, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Specify a readable task file with --task-file <path>.');
  }
  const resolvedCommand = adapter.resolveCommand?.(instanceCfg, ctx.state.repo_dir);
  const { key: sessionKey, id: resumeSessionId } = sessionPlan({
    state: ctx.state, pack, stage, phase, instance: instanceId, cfg: instanceCfg, command: resolvedCommand, flags, warnings
  });
  const prepared = prepareDispatch(ctx, pack, packDef, stage, instanceId, suppliedTask);
  const { run_id: runId, run_dir: runDir, task_file: taskFilePath, lessons_used: lessonsUsed } = prepared;
  const adapterInput = {
    instanceId, cfg: instanceCfg, repoDir: ctx.state.repo_dir, runDir, taskFilePath,
    stage, readOnly, resumeSessionId, redactor
  };

  if (flags['dry-run']) {
    const receipt = await adapter.dryRun(adapterInput);
    pack.prepared_run = prepared;
    saveState(ctx.stateDir, ctx.state);
    appendEvent(ctx.stateDir, ctx.config, {
      type: 'dispatch_dry_run',
      pack_id: pack.id,
      stage,
      instance: instanceId,
      run_id: runId,
      lessons_used: lessonsUsed
    });
    outJson({ run_id: runId, run_dir: runDir, dry_run: receipt, warnings: [...warnings, ...(receipt.warnings ?? [])], ...gitCheck });
    return;
  }

  const startedAt = new Date().toISOString();
  pack.inflight_run = {
    run_id: runId, run_dir: runDir, task_file: taskFilePath, stage, instance: instanceId,
    kind: adapter.kind, tier: pack.current_tier || 'tier1', active_instance: pack.active_instance,
    started_at: startedAt, session_id: resumeSessionId, session_key: sessionKey, pid: process.pid
  };
  const dispatch = { tier: pack.inflight_run.tier, instance: instanceId, sessionKey };
  if (!readOnly && !resumeSessionId && adapter.kind !== 'self' && pack.active_instance === instanceId) {
    pack.last_session_id = null;
    pack.last_session_route = null;
  }
  pack.prepared_run = null;
  if (stage === 'implement' && pack.last_verify?.repair_undo) delete pack.last_verify.repair_undo;
  if (stage === 'implement' && pack.last_review?.repair_undo) delete pack.last_review.repair_undo;
  saveState(ctx.stateDir, ctx.state);
  let result;
  let startedSessionId;
  let transition = null;
  try {
    const managed = ['acp', 'auto'].includes(adapter.kind);
    const executorVersion = !managed && resolvedCommand?.cmd ? await probeDispatchVersion(ctx, resolvedCommand) : null;
    const executable = resolvedCommand && { executable_path: resolvedCommand.cmd, executor_version: executorVersion };
    let change;
    if (resolvedCommand?.cmd && !managed) {
      // The version probe can finish after another command has updated the workspace state.
      const latest = readJsonSafe(ctx.paths.statePath);
      const current = latest.packs[packId];
      if (current?.inflight_run?.run_id !== runId || current.status === 'COMMITTED' || latest.loop_status === 'ABORTED') {
        throw new Error('版本探测期间派活已取消，请查看 grow-loop status。');
      }
      change = observeExecutor(latest, instanceId, redactor.redactValue(executable));
      saveState(ctx.stateDir, latest);
    }
    appendEvent(ctx.stateDir, ctx.config, {
      type: 'dispatch_started', pack_id: pack.id, stage, instance: instanceId, read_only: readOnly,
      run_id: runId, started_at: startedAt, resumed_session: resumeSessionId || null, lessons_used: lessonsUsed, ...executable,
      program_identity: programIdentity(resolvedCommand?.cmd),
      phase, tier: dispatch.tier, executor_tool: adapter.kind, executor_effort: instanceCfg.reasoning_effort ?? null,
      preparation_ms: Math.round(performance.now() - dispatchStarted)
    });
    if (change) {
      appendEvent(ctx.stateDir, ctx.config, {
        type: 'executor_version_changed', pack_id: pack.id, run_id: runId, stage, instance: instanceId, ...change
      });
      const oldVersion = change.old_version ?? '未知版本';
      const newVersion = change.new_version ?? '未知版本';
      warnings.push(`${redactor.redactString(instanceId)} 的程序换了：${oldVersion} → ${newVersion}`);
    }
    lock.release();
    result = await adapter.run({
      ...adapterInput,
      env: readOnly ? undefined : buildEnvironment(ctx.config.verification),
      resolvedCommand,
      executorVersion,
      startedAt,
      timeoutSec: flags.timeout ? Number(flags.timeout) : undefined,
      onSessionStarted(sessionId) {
        startedSessionId = sessionId;
        try { lock.acquire(); } catch (err) { warnings.push(err.message); return; }
        try {
          const latest = readJsonSafe(ctx.paths.statePath);
          const current = latest.packs[packId];
          const run = current?.inflight_run;
          if (run?.run_id !== runId || current.status === 'COMMITTED' || latest.loop_status === 'ABORTED') return;
          run.session_id = sessionId;
          if (!readOnly && !run.route_changed && current.active_instance === instanceId) {
            rememberSession(current, sessionId, stage, instanceId, sessionKey);
          }
          saveState(ctx.stateDir, latest);
        } finally { lock.release(); }
      }
    });
    lock.acquire();
    if (adapter.kind === 'custom-cmd' && instanceCfg.session_id_pattern && !result.session_id &&
        result.infra_error !== EXECUTABLE_NOT_FOUND) {
      warnings.push('custom-cmd 的 session_id_pattern 本次未匹配到会话号。');
    }
    if (result.status !== 'host_action_required') {
      if (managed && result.executor_version && resolvedCommand?.cmd) {
        const latest = readJsonSafe(ctx.paths.statePath);
        if (latest.packs[packId]?.inflight_run?.run_id === runId) {
          const observed = { executable_path: resolvedCommand.cmd, executor_version: result.executor_version };
          const diff = observeExecutor(latest, instanceId, redactor.redactValue(observed));
          if (diff) appendEvent(ctx.stateDir, ctx.config, {
            type: 'executor_version_changed', pack_id: packId, run_id: runId, stage, instance: instanceId, ...diff
          });
          saveState(ctx.stateDir, latest);
        }
      }
      appendEvent(ctx.stateDir, ctx.config, {
        type: 'dispatch_finished', run_id: runId, pack_id: pack.id, stage,
        elapsed_seconds: result.elapsed_seconds ?? null, status: result.status,
        token_usage: tokenSnapshot(result),
        ...(managed && { executor_version: result.executor_version })
      });
      // An operator may have changed the route, scope, or todos while the adapter ran.
      ctx.state = readJsonSafe(ctx.paths.statePath);
      ctx.manifest = readManifest(ctx.paths.manifestSnapshotPath) ?? ctx.manifest;
      const current = ctx.state.packs[packId];
      const run = current?.inflight_run;
      if (run?.run_id === runId && current.status !== 'COMMITTED' && ctx.state.loop_status !== 'ABORTED') {
        current.inflight_run = null;
        const executor = {
          executor_tool: adapter.kind, executor_model: instanceCfg.model ?? null,
          executor_effort: instanceCfg.reasoning_effort ?? null
        };
        dispatch.routeChanged = run.route_changed;
        dispatch.sessionId = startedSessionId || result.session_id || resumeSessionId;
        const pendingGate = checkPackGit(ctx, current, getPackDef(ctx.manifest, packId), false);
        if (pendingGate.action === 'PAUSE_FOR_HUMAN') {
          transition = pendingGate;
        } else if (result.status === 'interrupted') {
          saveState(ctx.stateDir, ctx.state);
          warnings.push('派单已取消，未自动重派。重新派发前请先核对工作区改动。');
        } else if (resumeSessionId && !startedSessionId && !result.session_id && (['ACP_RESUME', 'INFRA_RESUME'].includes(result.infra_error) || (!result.infra_error && !result.final_md &&
            result.status === 'failed' && /(?:no (?:conversation|session|thread) found|unknown session|(?:session|thread|conversation)[^\r\n]{0,160}(?:not found|does not exist|expired))/i
              .test(readLogTail(path.join(runDir, 'stderr.log')))))) {
          // Never replay a potentially billable call here. Leave the same stage pending for a fresh dispatch.
          if (readOnly) delete current.review_session;
          else invalidateSession(current);
          appendEvent(ctx.stateDir, ctx.config, { type: 'resume_unavailable', pack_id: packId, stage, run_id: runId });
          saveState(ctx.stateDir, ctx.state);
          transition = { outcome: 'resume_unavailable', stage, pack_id: packId, retry_flag: '--fresh' };
          warnings.push('工具未找到之前的会话，未扣修复或审查次数。核对当前文件后用 --fresh 重新派发。');
        } else if (managed && result.infra_error) {
          transition = recordInfraFailure(ctx, current, {
            instance: instanceId, infraError: result.infra_error, summary: result.summary, stage
          });
        } else if (stage === 'implement') {
          const markdown = readFinalReply(result.final_md);
          const infraError = implementInfraError(result, markdown, runDir);
          // A tool-reported error with a completion note is judged like any other run, by its exit code.
          const passed = !infraError && (result.status === 'completed' || (result.status === 'infra_error' && result.exit_code === 0));
          const blockedReason = passed && result.exit_code === 0 && markdown !== null
            ? parseImplementBlockedReason(markdown) : null;
          const completionNote = passed && !blockedReason ? parseCompletionNote(markdown) : null;
          if (completionNote?.missing.length) warnings.push(completionWarning(completionNote));
          transition = recordImplementOutcome(ctx, {
            packId, passed: passed && !blockedReason, blockedReason, completionNote, infraError,
            sessionId: startedSessionId || result.session_id || resumeSessionId, runId, dispatch, executor,
            summary: result.summary ?? (infraError
              ? toolFailureSummary(runDir, result, infraError, redactor) : failedRunSummary(runDir, result, instanceId, markdown, redactor))
          });
          recordOutOfScopeReport(ctx, packId, runId, markdown, warnings);
          markDispatchLogs(ctx, runDir, packId, result, transition);
        } else if (readOnly && result.infra_error === EXECUTABLE_NOT_FOUND) {
          transition = recordInfraFailure(ctx, current, {
            instance: instanceId, infraError: result.infra_error, summary: result.summary, stage
          });
        } else if (readOnly && result.status === 'completed' && !result.infra_error && result.final_md) {
          transition = recordReviewReport(ctx, {
            packId, reportPath: result.final_md, reviewer: instanceId, reviewerModel: instanceCfg.model || null,
            reviewRound, runId, executor, dispatch
          });
          markDispatchLogs(ctx, runDir, packId, result, transition);
        }
      } else {
        // A newer dispatch, a commit or an abort superseded this run; keep a trace of the result.
        appendEvent(ctx.stateDir, ctx.config, {
          type: 'stale_result_dropped', pack_id: packId, run_id: runId, stage,
          current_run_id: run?.run_id ?? null, pack_status: current?.status ?? null,
          loop_status: ctx.state.loop_status, result_status: result.status
        });
      }
    }
  } finally {
    if (result?.status !== 'host_action_required') {
      lock.acquire();
      const latest = readJsonSafe(ctx.paths.statePath);
      const current = latest.packs[packId];
      if (current?.inflight_run?.run_id === runId) {
        current.inflight_run = null;
        saveState(ctx.stateDir, latest);
      }
    }
  }

  outJson({ run_id: runId, run_dir: runDir, result, transition, warnings, ...gitCheck,
    ...(transition?.question && { question: transition.question }) });
}

// The tool's environment problem counts only when it handed back no completion note or blocked section.
// Then a problem the tool reported itself, or a failed run that printed nothing at all, charges no repair.
function implementInfraError(result, markdown, runDir) {
  const handedBack = markdown !== null && (parseImplementBlockedReason(markdown) !== null
    || parseCompletionNote(markdown).missing.length < Object.keys(completionSections).length);
  if (SOFT_INFRA_ERRORS.has(result.infra_error)) return handedBack ? null : result.infra_error;
  if (result.infra_error || handedBack) return result.infra_error || null;
  const stdout = readLogTail(path.join(runDir, 'stdout.log'));
  const stderr = readLogTail(path.join(runDir, 'stderr.log'));
  if (reportsToolProblem(stdout, stderr)) return TOOL_REPORTED_ERROR;
  if (result.status === 'failed' && !String(markdown ?? '').trim() && !stderr.trim()) return TOOL_SILENT_EXIT;
  return null;
}

function lastLines(text, count = 3) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-count).join(' / ').slice(0, 600);
}

// A code failure keeps the last lines the tool printed, so the repair brief and the human see the error.
// The quoted part is redacted on its own, so patterns anchored to a whole value still match.
function failedRunSummary(runDir, result, instanceId, markdown, redactor) {
  const tail = lastLines(readLogTail(path.join(runDir, 'stderr.log'))) || lastLines(markdown);
  return `执行工具「${redactor.redactString(instanceId)}」退出码 ${result.exit_code}${tail ? `：${redactor.redactString(tail)}` : ''}`;
}

function readLogTail(file) {
  try {
    return fs.readFileSync(file, 'utf8').slice(-16384);
  } catch {
    return '';
  }
}

function toolFailureSummary(runDir, result, infraError, redactor) {
  const stdout = readLogTail(path.join(runDir, 'stdout.log'));
  const stderr = readLogTail(path.join(runDir, 'stderr.log'));
  if (infraError !== TOOL_SILENT_EXIT) return redactor.redactString(describeToolFailure(stdout, stderr, result.exit_code));
  return `工具没交回任何说明，退出码 ${result.exit_code ?? '无'}`;
}

function completionWarning({ missing }) {
  return `执行者的完成说明缺：${missing.join('、')}。`;
}

function readFinalReply(finalMd) {
  if (!finalMd) return null;
  try {
    return fs.readFileSync(finalMd, 'utf8');
  } catch {
    return null;
  }
}

function recordOutOfScopeReport(ctx, packId, runId, markdown, warnings) {
  if (markdown === null) return;
  const report = parseOutOfScopeItems(markdown, { includeSection: true });
  if (report.items.length) {
    addScopeTodos(ctx, { packId, runId, texts: report.items, reason: 'Reported by the executor as out of scope.' });
  } else if (report.hasSection) {
    warnings.push('执行者的最终回复含「超范围没改」一节，但未解析出待办。');
  }
}

function checkPackGit(ctx, pack, packDef, shouldCheck) {
  if (!pack) return {};
  if (pack.gate?.reason === ALLOWED_GATE_REASONS.EXTERNAL_COMMIT ||
      pack.gate?.reason === ALLOWED_GATE_REASONS.EXECUTOR_BLOCKED ||
      pack.gate?.infra_error === EXECUTABLE_NOT_FOUND ||
      pack.gate?.reason === ALLOWED_GATE_REASONS.OUT_OF_SCOPE_CHANGE) {
    return buildNextDirective(ctx, pack, packDef);
  }
  if (!shouldCheck || pack.status === 'COMMITTED') return {};
  const gitWatch = checkExternalCommits(ctx, pack, packDef);
  if (gitWatch?.status === 'blocked') return buildNextDirective(ctx, pack, packDef);
  return gitWatch ? { git_watch: gitWatch } : {};
}

function executorFlags(flags) {
  return Object.fromEntries(['tool', 'model', 'effort']
    .filter((field) => Object.hasOwn(flags, 'executor-' + field))
    .map((field) => ['executor_' + field, requireText(flags['executor-' + field], 'executor-' + field)]));
}

function cmdRecord(sub, flags) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  if (sub === 'external') {
    outJson(recordExternalCompletion(ctx, { packId: flags.pack, note: flags.note }));
    return;
  }

  const packId = flags.pack || ctx.state.active_pack_id;
  const pack = ctx.state.packs[packId];
  const packDef = getPackDef(ctx.manifest, packId);

  if (sub === 'implement') {
    if ('blocked' in flags && 'passed' in flags) {
      throw new Error('Use either --blocked "<reason>" or --passed.');
    }
    const passed = Boolean(flags.passed) && !flags.failed && !flags['infra-error'];
    let completionNote = null;
    if (flags['note-file'] !== undefined) {
      if (!passed) throw new Error('Use --note-file only with --passed.');
      const markdown = readFinalReply(path.resolve(requireText(flags['note-file'], 'note-file')));
      if (markdown === null) throw new Error('--note-file must point to a readable Markdown file.');
      if (parseImplementBlockedReason(markdown)) {
        throw new Error('The note file has a 没做完 section. Record it with --blocked "<reason>" instead.');
      }
      completionNote = parseCompletionNote(markdown);
    }
    const res = recordImplementOutcome(ctx, {
      packId,
      passed,
      completionNote,
      blockedReason: flags.blocked === undefined ? null : requireText(flags.blocked, 'blocked'),
      infraError: flags['infra-error'] || null,
      sessionId: flags['session-id'] || null,
      runId: flags['run-id'] || null,
      executor: executorFlags(flags),
      summary: flags.summary || ''
    });
    const warning = !passed || 'blocked' in flags ? null
      : completionNote ? (completionNote.missing.length ? completionWarning(completionNote) : null)
        : '没有登记完成说明：把原因、怎么解决的、怎么验证的写进文件，用 --note-file 传入。';
    outJson(warning ? { ...res, warnings: [warning] } : res);
    return;
  }

  if (sub === 'verify') {
    const gitCheck = checkPackGit(ctx, pack, packDef, pack?.status === 'VERIFY');
    if (gitCheck.action === 'PAUSE_FOR_HUMAN') {
      outJson(gitCheck);
      return;
    }
    const claimsPass = Boolean(flags.passed) && !flags.failed;
    if (claimsPass && getVerificationCommands(ctx.config, packDef).length && !flags['allow-self-report']) {
      throw new Error('Verification commands are configured: run "grow-loop verify" so the CLI checks real exit codes, or pass --allow-self-report to record an unchecked pass.');
    }
    const res = recordVerifyOutcome(ctx, {
      packId,
      passed: Boolean(flags.passed) && !flags.failed,
      command: flags.command || null,
      summary: flags.summary || ''
    });
    outJson({ ...res, ...gitCheck });
    return;
  }

  if (sub === 'review') {
    const gitCheck = checkPackGit(ctx, pack, packDef, pack?.status === 'REVIEW');
    if (gitCheck.action === 'PAUSE_FOR_HUMAN') {
      outJson(gitCheck);
      return;
    }
    if ('report' in flags) {
      if (typeof flags.report !== 'string' || !flags.report.trim()) throw new Error('Specify --report <report.md>.');
      if (['findings-file', 'findings', 'verdict', 'summary'].some((flag) => flag in flags)) {
        throw new Error('With --report, put the verdict, summary and findings in the Markdown report.');
      }
      const reviewer = flags.reviewer || (pack?.inflight_run?.stage === 'review' && pack.inflight_run.kind === 'self'
        ? pack.inflight_run.instance : 'self');
      const res = recordReviewReport(ctx, {
        packId,
        reportPath: path.resolve(flags.report),
        reviewer,
        executor: executorFlags(flags)
      });
      outJson({ ...res, ...gitCheck });
      return;
    }
    if (Object.keys(executorFlags(flags)).length) throw new Error('Use --report to record the self-review executor.');
    if (reviewedAcceptance(packDef).length) {
      throw new Error('审查结果要用审查报告登记：grow-loop record review --report <report.md> --reviewer <审查员>，报告里逐条给验收结论。');
    }
    if (pack && priorReviewItems(ctx, pack).length) {
      throw new Error('上一轮还有问题，审查结果要用审查报告登记：grow-loop record review --report <report.md> --reviewer <审查员>，在 prior 里逐条给 fixed 或 open。');
    }
    let findings = [];
    if (flags['findings-file']) {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(flags['findings-file']), 'utf8'));
      findings = Array.isArray(parsed) ? parsed : (parsed.findings || []);
    } else if (flags.findings) {
      findings = JSON.parse(flags.findings);
    }
    const res = recordReviewOutcome(ctx, {
      packId,
      verdict: flags.verdict || (findings.length ? 'fail' : 'pass'),
      findings,
      summary: flags.summary || '',
      reviewer: flags.reviewer || null
    });
    outJson({ ...res, ...gitCheck });
    return;
  }

  if (sub === 'commit') {
    if (pack?.gate?.reason === ALLOWED_GATE_REASONS.EXTERNAL_COMMIT) {
      outJson(buildNextDirective(ctx, pack, packDef));
      return;
    }
    const gitInfo = flags['from-git'] ? readGitHeadCommit(ctx.state.repo_dir) : null;
    if (flags['from-git'] && !gitInfo) {
      throw new Error('Unable to read the Git HEAD commit for --from-git. Use --sha <commit-hash> to record it manually.');
    }
    const sha = flags.sha || gitInfo?.sha;
    if (!sha) throw new Error('Specify --from-git or --sha <commit-hash>');
    const res = recordCommitOutcome(ctx, {
      packId,
      sha,
      message: flags.message || gitInfo?.message || '',
      files: flags.files ?? gitInfo?.files ?? 0,
      insertions: flags.insertions ?? gitInfo?.insertions ?? 0,
      deletions: flags.deletions ?? gitInfo?.deletions ?? 0,
      fromGit: Boolean(gitInfo)
    });
    outJson(res);
    return;
  }

  if (sub === 'lesson') throw new Error('0.3.0 起 record lesson 改成了 grow-loop lesson add，要附上人的原话（--human）。');
  throw new Error(`Unknown record subcommand "${sub}". Use: implement | verify | review | commit | external`);
}

async function cmdVerify(flags) {
  const recordBaseline = 'record-baseline' in flags;
  if (recordBaseline && 'mark-env' in flags) {
    throw new Error('--record-baseline 和 --mark-env 不能一起用。');
  }
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const timeoutSec = flags.timeout ? Number(flags.timeout) : undefined;
  if (recordBaseline) {
    outJson(await recordVerificationBaseline(ctx, { timeoutSec }));
    return;
  }
  const packId = flags.pack || ctx.state.active_pack_id;
  const pack = ctx.state.packs[packId];
  const gitCheck = checkPackGit(ctx, pack, getPackDef(ctx.manifest, packId),
    pack?.status === 'VERIFY' || Boolean(pack?.last_verify?.repair_undo && typeof flags['mark-env'] === 'string' && flags['mark-env'].trim()));
  if (gitCheck.action === 'PAUSE_FOR_HUMAN') {
    outJson(gitCheck);
    return;
  }
  const res = await runVerification(ctx, {
    packId,
    timeoutSec,
    markEnv: flags['mark-env']
  });
  outJson({ ...res, ...gitCheck, ...(res.transition?.question && { question: res.transition.question }) });
}

function cmdResume(flags) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const res = resumeFromGate(ctx, {
    packId: flags.pack || ctx.state.active_pack_id,
    action: flags.action || 'approve',
    decision: flags.decision || '',
    instance: flags.instance || null
  });
  outJson(res);
}

function cmdReview(sub, flags) {
  if (sub !== 'withdraw') throw new Error('Unknown review subcommand. Use: withdraw.');
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const evidence = chooseFlag(flags, 'missing-locator', 'diff-quote');
  const index = Number(requireText(flags.finding, 'finding'));
  outJson(withdrawFinding(ctx, {
    packId: flags.pack || ctx.state.active_pack_id,
    index,
    reason: requireText(flags.reason, 'reason'),
    missingLocator: evidence === 'missing-locator',
    quoteFile: evidence === 'diff-quote' ? path.resolve(requireText(flags['diff-quote'], 'diff-quote')) : null
  }));
}

function cmdReport(flags) {
  if (flags.brief !== undefined && flags.brief !== true) throw Error('请单独使用 --brief。');
  const ctx = loadWorkspace(flags.repo, flags['state-dir'], { allowPendingManifest: true, readOnly: true });
  process.stdout.write(buildProgressReport(ctx, { brief: flags.brief === true }));
}

function cmdEvidence(flags) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir']);
  const outPath = flags.out ? path.resolve(flags.out) : undefined;
  const res = generateEvidencePack(ctx, outPath);
  if (res.path === ctx.paths.evidenceMdPath) maintainLogs(flags, true);
  outJson(res);
}

async function main() {
  if (process.argv[2] === 'agents') {
    try { outJson(await agentCommand(process.argv.slice(3))); }
    catch (err) { process.stderr.write('[grow-loop] ' + err.message + '\n'); process.exitCode = 1; }
    return;
  }
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];

  if (!cmd || cmd === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }

  let lock;
  try {
    const readOnly = ['status', 'report'].includes(cmd) || (cmd === 'probe' && flags.local !== undefined)
      || (cmd === 'gc' && flags['dry-run'] === true);
    if (!readOnly) {
      const dir = resolveStateDir(flags.repo, flags['state-dir']);
      lock = workspaceLock(dir);
      lock.acquire();
      if (dir !== resolveStateDir(flags.repo, flags['state-dir'])) throw Error('工作区已变化，请重试。');
    }
    if (cmd === 'init') cmdInit(flags);
    else if (cmd === 'gc') outJson(collectLogs(flags, positionals));
    else if (cmd === 'use') await cmdUse(flags);
    else if (cmd === 'import') cmdImport(flags);
    else if (cmd === 'probe') await cmdProbe(flags);
    else if (cmd === 'status') cmdStatus(flags);
    else if (cmd === 'answer') cmdAnswer(flags);
    else if (cmd === 'manifest-ack') cmdManifestAck(flags);
    else if (cmd === 'pack') cmdPack(positionals[1], flags);
    else if (cmd === 'forward') cmdForward(flags);
    else if (cmd === 'todo') cmdTodo(positionals[1], flags);
    else if (cmd === 'lesson') cmdLesson(positionals[1], flags);
    else if (cmd === 'ideas') cmdIdeas(flags);
    else if (cmd === 'next') cmdNext(flags);
    else if (cmd === 'dispatch') await cmdDispatch(flags, lock);
    else if (cmd === 'verify') await cmdVerify(flags);
    else if (cmd === 'record') cmdRecord(positionals[1], flags);
    else if (cmd === 'resume') cmdResume(flags);
    else if (cmd === 'review') cmdReview(positionals[1], flags);
    else if (cmd === 'evidence') cmdEvidence(flags);
    else if (cmd === 'report') cmdReport(flags);
    else throw new Error(`Unknown command "${cmd}". Run "grow-loop --help".`);
  } catch (err) {
    if (err instanceof ManifestChangedError) {
      const stateDir = resolveStateDir(flags.repo, flags['state-dir']);
      const question = buildQuestion({ stateDir, paths: getStatePaths(stateDir), manifestChange: err.pending });
      outJson({ ok: false, error: 'manifest_changed', message: err.message, ...err.pending, question });
    } else {
      if (err.question) outJson({ ok: false, question: err.question });
      process.stderr.write(`[grow-loop error] ${err.message || err}\n`);
    }
    process.exitCode = 1;
  } finally {
    lock?.release();
  }
}

main();
