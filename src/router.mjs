import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { appendEvent, expandPackScope, invalidateSession, readEvents, readJsonSafe, readVerificationBaseline, rememberSession, saveState, writeJsonAtomic, writeManifestWithReason } from './state.mjs';
import { buildRedactor } from './redact.mjs';
import { repoRelativePath } from './scope-paths.mjs';
import { packFillSteps, packNeeds } from './handoff.mjs';
import { ambiguityGate, approvedEffectKeys, effectGate, pendingEffects, pendingQuestions, questionGroups, refreshQuestions } from './question-scope.mjs';
import { acceptanceEvidenceFromNote, packAcceptance, reviewedAcceptance } from './acceptance.mjs';
import { matchesPreview, parseBlockedParts, taskBriefWarnings, taskFingerprint } from './task-builder.mjs';
import { getVerificationCommands } from './verify.mjs';
import { ALLOWED_GATE_REASONS, createGate, PREFLIGHT_GATE_REASONS } from './gate.mjs';
import { deferInRoundTechDebt, inRoundTechDebt, recordReviewTechDebt } from './tech-debt.mjs';
import { addProjectCard, deleteProjectCard, describeCard, reviewCardFiles, selectCards, textBlock } from './lesson-cards.mjs';
import { getBlockingReviewSeverities } from './review-report.mjs';
import { programIdentity } from './registry.mjs';
import { getAdapter } from './adapters/index.mjs';
import { reviewerConfigProblem } from './reviewer.mjs';
import { checkExternalCommits, differencesFromReviewed, existedAtCommit, readCommitFiles, readGitPosition, readPackageAddedLines, readWorktreeSnapshot, scanCommitScope, scanOutOfScopeChanges, snapshotReviewedTree } from './git-watch.mjs';
import { EXECUTABLE_NOT_FOUND, infraErrorLabel, writeRunResult } from './adapters/base.mjs';
import { buildQuestion, dispatchStillRunning, NEXT_COMMANDS } from './shell-api.mjs';
import { checkDependencies, explainBlock, selectActivePack } from './schedule.mjs';

export function getBudgets(config) {
  return {
    tier1MaxRepairs: config?.budgets?.tier1_max_repairs ?? 2,
    tier2MaxRepairs: config?.budgets?.tier2_max_repairs ?? 2,
    maxReviewRounds: config?.review?.max_rounds ?? 2,
    reviewMode: config?.review?.mode ?? 'closing-full',
    blockingSeverities: getBlockingReviewSeverities(config),
    round2NonDivergent: config?.review?.round2_non_divergent ?? true,
    blastRadius: {
      escalateTier2Files: config?.blast_radius?.escalate_tier2_files ?? 25,
      escalateTier2CrossModule: config?.blast_radius?.escalate_tier2_cross_module ?? true,
      pauseSplitFiles: config?.blast_radius?.pause_split_files ?? 50
    }
  };
}

export function resolveTierInstance(config, tier, pack) {
  const routing = config?.routing || {};
  if (tier === 'reviewer') {
    return pack?.review_instance || routing.reviewer || routing.tier2 || routing.tier1 || 'self';
  }
  if (tier === 'tier2') {
    return routing.tier2 || routing.tier1 || 'self';
  }
  return routing.tier1 || 'self';
}

// Who may review: not the coordinator, not one of this package's implementers, and with a model in the
// config, so the record says who reviewed with what. Returns the problem in words, or null.
export function reviewerProblem(ctx, pack, reviewer) {
  return reviewerAssessment(ctx, pack, reviewer).problem ?? null;
}

// A tool on standby is not a contributor. Only an explicitly selected, distinct
// managed review instance may review work made by the same registered tool.
export function reviewerAssessment(ctx, pack, reviewer) {
  const cfg = ctx.config?.executors?.[reviewer];
  const actual = [];
  const implementers = pack && packImplementers(ctx, pack, actual);
  const problem = reviewerConfigProblem(reviewer, cfg, implementers, ctx.paths?.configPath);
  if (problem) return { problem };
  // Do not let a second config ID or a change from native CLI to ACP erase who wrote the code.
  const kind = String(cfg.kind).toLowerCase();
  const resolve = c => getAdapter(c.kind).resolveCommand?.(c, ctx.state.repo_dir);
  const route = resolve(cfg);
  if (kind === 'auto' && !route?.review) return { problem: route?.error || '所选工具没有只读审查授权。' };
  if (kind === 'acp' && !route?.review) return { problem: route?.error || '该 ACP 程序未通过只读登记，请改选独立审查员。' };
  const key = programIdentity(route?.cmd);
  const conflicts = new Set(actual
    .filter(row => key && (row.program_identity || programIdentity(row.executable_path)) === key)
    .map(row => row.instance));
  for (const name of implementers ?? []) {
    const dev = ctx.config.executors[name];
    if (dev && ((cfg.local_tool && cfg.local_tool === dev.local_tool) ||
        (key && programIdentity(resolve(dev)?.cmd) === key))) conflicts.add(name);
  }
  if (!conflicts.size) return {};
  const { routing } = ctx.config;
  const grant = routing?.same_tool_review;
  const tool = cfg.local_tool;
  const managed = tool && key && grant?.reviewer === reviewer && routing.reviewer === reviewer &&
    reviewer === 'local-' + tool + '-reviewer' && grant.tool === tool && grant.fingerprint &&
    grant.fingerprint === cfg.agent_fingerprint &&
    (['codex', 'claude'].includes(tool) ? kind === tool : kind === 'auto' && cfg.agent === tool) &&
    [...conflicts].every(name => name === 'local-' + tool && ctx.config.executors[name]?.local_tool === tool);
  if (!managed) return { problem: '该程序参与过本包开发，不能换实例名或协议后给自己审查。受管工具可用 use --reviewer 指定同工具新会话只读复核。' };
  if (['args','extra_args','prefix_args','executable','env','shell','read_only_args'].some(k => Object.hasOwn(cfg, k))) {
    return { problem: '同工具复核只能使用受管工具的默认只读启动参数。' };
  }
  return { review_mode: 'same_tool' };
}

function packImplementers(ctx, pack, actual) {
  const instances = new Set();
  const events = ctx.paths?.eventsPath ? readEvents(ctx.paths.eventsPath) : [];
  for (const event of events) {
    const { type, pack_id: packId, stage, instance } = event;
    if (packId !== pack.id || !instance) continue;
    if (['implement_completed', 'implement_blocked'].includes(type) || (type === 'dispatch_started' && stage === 'implement')) {
      instances.add(instance);
      actual.push(event);
    }
  }
  if (!instances.size && pack.active_instance) instances.add(pack.active_instance);
  return instances;
}

export function pauseForReviewer(ctx, pack, reviewer, problem) {
  const gate = createGate(ALLOWED_GATE_REASONS.REVIEWER_INVALID, `${pack.id} 派不了审查：${problem}`, {
    recommended_action: 'retry',
    allowed_resume_actions: ['retry', 'switch_instance', 'abort']
  });
  Object.assign(gate, { resume_status: 'REVIEW', instance: reviewer, problem });
  pack.review_instance = reviewer;
  pauseForHuman(ctx, pack, gate);
  return { outcome: 'paused_reviewer_invalid', gate: pack.gate, question: buildQuestion(ctx, pack) };
}

export function getPackDef(manifest, packId) {
  return (manifest.packs || []).find((p) => p.id === packId) || null;
}

export function requireHandoffPreflight(pack, packDef, ctx) {
  const preflight = pack.status === 'PENDING' || PREFLIGHT_GATE_REASONS.has(pack.gate?.reason);
  if (pack.gate?.reason === 'EXTERNAL_EFFECT' || (preflight && (packDef?.handoff || pendingEffects(pack, packDef).length))) {
    const error = new Error('Run "grow-loop next" and follow its directive to finish handoff preflight.');
    if (ctx) error.question = buildQuestion(ctx, pack);
    throw error;
  }
}

// A package that `next` has not started cannot be dispatched or recorded without its required fields.
export function requirePackFields(pack, packDef, ctx) {
  if (pack.status !== 'PENDING' || !packNeeds(packDef, ctx?.state?.repo_dir).length) return;
  const error = new Error('Run "grow-loop next" and fill the package fields it lists before starting this package.');
  if (ctx) error.question = buildQuestion(ctx, pack);
  throw error;
}

export function evaluateBlastRadius(config, packDef, packState = null) {
  const { blastRadius } = getBudgets(config);
  const estimatedFiles = Math.max(
    Number(packDef.estimated_files || 0),
    Array.isArray(packDef.scope_files) ? packDef.scope_files.length : 0
  );
  const crossModule = Boolean(packDef.cross_module);
  const risk = String(packDef.risk || 'medium').toLowerCase();
  const resolvedGates = packState?.resolved_gates || {};

  const shouldPauseSplit =
    !packDef.blast_radius_approved &&
    !resolvedGates[ALLOWED_GATE_REASONS.BLAST_RADIUS_SPLIT] &&
    estimatedFiles >= blastRadius.pauseSplitFiles;
  const shouldStartTier2 =
    risk === 'high' ||
    estimatedFiles >= blastRadius.escalateTier2Files ||
    (blastRadius.escalateTier2CrossModule && crossModule);

  const reasons = [];
  const manualTier = ['tier1', 'tier2'].includes(packDef.tier) ? packDef.tier : null;
  if (manualTier) reasons.push(`manual tier=${manualTier}`);
  if (risk === 'high') reasons.push('risk=high');
  if (estimatedFiles >= blastRadius.escalateTier2Files) {
    reasons.push(`estimated_files=${estimatedFiles} >= ${blastRadius.escalateTier2Files}`);
  }
  if (blastRadius.escalateTier2CrossModule && crossModule) {
    reasons.push('cross_module=true');
  }

  return {
    estimated_files: estimatedFiles,
    cross_module: crossModule,
    risk,
    should_pause_split: shouldPauseSplit,
    initial_tier: manualTier || (shouldStartTier2 ? 'tier2' : 'tier1'),
    reasons
  };
}

function describeBlock({ id, waiting_on: waitingOn, unknown, removed, cycle }) {
  const reasons = [
    ...(cycle ? [`is in a dependency cycle ${cycle.join(' -> ')}`] : []),
    ...(waitingOn.length ? [`waits for ${waitingOn.join(', ')}`] : []),
    ...(unknown.length ? [`depends on unknown pack ${unknown.join(', ')}`] : []),
    ...(removed.length ? [`depends on ${removed.join(', ')}, removed from the manifest before commit`] : [])
  ];
  return `${id} ${reasons.join('; ')}.`;
}

/**
 * Advance a PENDING pack through PREFLIGHT -> GATE_CHECK -> IMPLEMENT (or PAUSED_FOR_HUMAN).
 * Without `packId`, select the active pack; with it, advance that pack only.
 */
export function startOrAdvanceActivePack(ctx, packId = null) {
  const { stateDir, config, manifest, state } = ctx;
  if (state.loop_status === 'ABORTED') return { action: 'ABORTED' };
  const activeId = packId ?? selectActivePack(state, manifest);
  if (!activeId) {
    state.loop_status = 'COMPLETED';
    state.active_pack_id = null;
    saveState(stateDir, state);
    return { action: 'COMPLETED', message: 'All work packages are committed. Run "grow-loop evidence" to generate the evidence pack.' };
  }

  if (!packId) state.active_pack_id = activeId;
  const pack = state.packs[activeId];
  let packDef = getPackDef(manifest, activeId);
  if (!packDef) {
    throw new Error(`Active pack "${activeId}" missing from manifest.json`);
  }

  if (pack.status === 'PENDING') {
    // Selection reaches a blocked package only when no package can advance; a resumed one may wait alone.
    const deps = checkDependencies(state, packDef);
    if (!deps.satisfied) {
      const { stuck, blocked } = explainBlock(state, manifest, activeId);
      const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
      // Redact each ID before composing, so patterns anchored to a whole ID still match.
      const shown = redactor.redactValue(blocked);
      const lead = stuck ? 'No work package can start.'
        : `Pack ${redactor.redactString(activeId)} cannot start yet. Run "${NEXT_COMMANDS.next}" to start a package that can.`;
      return {
        action: 'BLOCKED_DEPENDENCY',
        pack_id: activeId,
        missing_dependencies: deps.missing,
        blocked_packs: shown,
        question: buildQuestion(ctx, pack),
        warnings: taskBriefWarnings(packDef, config, state.repo_dir),
        message: `${lead} ${shown.map(describeBlock).join(' ')}`
      };
    }

    const needs = packNeeds(packDef, state.repo_dir);
    if (needs.length) {
      return {
        action: 'NEEDS_FILL',
        pack_id: activeId,
        needs,
        next_steps: [...packFillSteps(needs), `Run: ${NEXT_COMMANDS.next}`],
        question: buildQuestion(ctx, pack),
        warnings: taskBriefWarnings(packDef, config, state.repo_dir)
      };
    }
    if (packDef.handoff?.needs?.length) {
      packDef = { ...packDef, handoff: { ...packDef.handoff, needs: [] } };
      const packs = manifest.packs.map((entry) => entry.id === activeId ? packDef : entry);
      writeManifestWithReason(ctx, { ...manifest, packs }, 'Required handoff fields are complete.', 'handoff_filled');
    }

    if (!pack.started_at) {
      pack.started_at = new Date().toISOString();
      const position = readGitPosition(state.repo_dir);
      pack.base_commit = position?.head ?? null;
      pack.base_branch = position?.branch ?? null;
      pack.start_worktree = readWorktreeSnapshot(state.repo_dir);
    }
    pack.resolved_gates = pack.resolved_gates || {};
    const br = evaluateBlastRadius(config, packDef, pack);
    pack.blast_radius = br;
    pack.initial_tier = br.initial_tier;
    pack.current_tier = br.initial_tier;
    pack.active_instance = resolveTierInstance(config, br.initial_tier);

    appendEvent(stateDir, config, {
      type: 'preflight_evaluated',
      pack_id: activeId,
      blast_radius: br,
      initial_tier: pack.initial_tier,
      active_instance: pack.active_instance
    });

    if (br.should_pause_split) {
      pack.status = 'PAUSED_FOR_HUMAN';
      pack.gate = createGate(
        ALLOWED_GATE_REASONS.BLAST_RADIUS_SPLIT,
        `${activeId} 预计改动 ${br.estimated_files} 个文件，到了 ${getBudgets(config).blastRadius.pauseSplitFiles} 个的上限。请决定拆小，还是直接用${br.initial_tier === 'tier1' ? '一档' : '二档'}执行。`,
        {
          recommended_action: 'split_or_approve_' + br.initial_tier,
          allowed_resume_actions: ['approve', 'abort']
        }
      );
      appendEvent(stateDir, config, {
        type: 'gate_paused',
        pack_id: activeId,
        gate_reason: ALLOWED_GATE_REASONS.BLAST_RADIUS_SPLIT,
        summary: pack.gate.summary
      });
      saveState(stateDir, state);
      return buildNextDirective(ctx, pack, packDef);
    }

    // Check open ambiguity / external effects gates before dispatching
    const [pending] = pendingQuestions(state, pack, questionGroups(manifest).get(activeId));
    if (pending) {
      pack.status = 'PAUSED_FOR_HUMAN';
      pack.gate = ambiguityGate(pack, pending);
      appendEvent(stateDir, config, {
        type: 'gate_paused',
        pack_id: activeId,
        gate_reason: ALLOWED_GATE_REASONS.AMBIGUITY,
        ...pending
      });
      saveState(stateDir, state);
      return buildNextDirective(ctx, pack, packDef);
    }

    const remaining = pendingEffects(pack, packDef);
    if (remaining.length) {
      pack.status = 'PAUSED_FOR_HUMAN';
      pack.gate = effectGate(pack, remaining);
      appendEvent(stateDir, config, {
        type: 'gate_paused',
        pack_id: activeId,
        gate_reason: ALLOWED_GATE_REASONS.EXTERNAL_EFFECT,
        external_effects: remaining
      });
      saveState(stateDir, state);
      return buildNextDirective(ctx, pack, packDef);
    }

    pack.status = 'IMPLEMENT';
    saveState(stateDir, state);
  }

  return buildNextDirective(ctx, pack, packDef);
}

// A suggestion only. run-pack checks the live plan, full fingerprint and worktree again.
export function runPackCommand(ctx, pack, def, { suggestPreview = false } = {}) {
  const { state, config } = ctx;
  if (!def || state.loop_status !== 'RUNNING' || pack.id !== state.active_pack_id ||
      !/^[\w.][\w.-]*$/.test(pack.id) || pack.gate || pack.evidence_pending ||
      Object.values(state.packs).some(p => p.inflight_run) || def.external_effects?.length ||
      !['IMPLEMENT', 'VERIFY', 'REVIEW'].includes(pack.status) ||
      (pack.status !== 'REVIEW' && !getVerificationCommands(config, def).length) ||
      (config.verification?.baseline && !readVerificationBaseline(ctx.paths.baselinePath))) return null;
  const instance = pack.status === 'REVIEW' ? resolveTierInstance(config, 'reviewer', pack)
    : pack.active_instance || resolveTierInstance(config, pack.current_tier || 'tier1');
  if ((config.executors?.[instance]?.kind ?? 'self') === 'self') return null;
  if (pack.status !== 'VERIFY') {
    const stage = pack.status.toLowerCase();
    if (!pack.prepared_run?.brief_digest || !matchesPreview(pack, stage, instance,
      taskFingerprint(ctx, pack, def, stage, instance))) {
      if (!suggestPreview) return null;
      return stage === 'review' ? NEXT_COMMANDS.review + ' --dry-run' : NEXT_COMMANDS.dryRun;
    }
  }
  if (buildRedactor(config?.redaction?.extra_patterns || []).redactString(pack.id) !== pack.id) return null;
  return `grow-loop run-pack --pack ${pack.id}`;
}

export function buildNextDirective(ctx, pack, packDef) {
  const { stateDir, config } = ctx;
  const budgets = getBudgets(config);
  const packInfo = {
    pack_id: pack.id,
    title: pack.title,
    warnings: taskBriefWarnings(packDef, config, ctx.state.repo_dir)
  };
  const injectedLessons = (role, instance) => selectCards(ctx, packDef, { role, instance }).map(describeCard);
  // Commands without --pack act on the active package, so a directive for another one names it.
  const packArg = /^[\w.-]+$/.test(pack.id) ? pack.id : JSON.stringify(pack.id);
  const forPack = (command) => pack.id === ctx.state.active_pack_id ? command : `${command} --pack ${packArg}`;

  if (pack.status === 'PAUSED_FOR_HUMAN') {
    const gate = pack.gate?.reason === ALLOWED_GATE_REASONS.OUT_OF_SCOPE_CHANGE
      ? buildRedactor(config?.redaction?.extra_patterns || []).redactValue(pack.gate) : pack.gate;
    return {
      action: 'PAUSE_FOR_HUMAN',
      ...packInfo,
      gate,
      resume_hint: forPack(`grow-loop resume --decision "<your decision>" --action <${(pack.gate?.allowed_resume_actions || ['approve']).join('|')}>`),
      question: buildQuestion(ctx, pack)
    };
  }

  if (pack.status === 'IMPLEMENT') {
    const isRepair = getRepairRounds(pack) > 0;
    return {
      action: 'IMPLEMENT',
      mode: isRepair ? 'REPAIR' : 'INITIAL',
      ...packInfo,
      tier: pack.current_tier,
      instance: pack.active_instance,
      repair_budget: {
        tier1_used: pack.tier1_repairs,
        tier1_max: tierRepairLimit(pack, 'tier1', budgets),
        tier2_used: pack.tier2_repairs,
        tier2_max: tierRepairLimit(pack, 'tier2', budgets)
      },
      new_tests_policy: config?.verification?.new_tests || 'optional',
      injected_lessons: injectedLessons('dev', pack.active_instance || resolveTierInstance(config, pack.current_tier || 'tier1')),
      pending_blocking_findings: pack.pending_blocking_findings || [],
      next_command: runPackCommand(ctx, pack, packDef, { suggestPreview: true }) ?? `${forPack(NEXT_COMMANDS.dryRun)} (then ${forPack(NEXT_COMMANDS.dispatch)})`
    };
  }

  if (pack.status === 'VERIFY') {
    const { new_tests, timeout_sec, output_encoding, retry_once, baseline } = config?.verification ?? {};
    const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
    return {
      action: 'VERIFY',
      ...packInfo,
      verification: redactor.redactValue({
        commands: getVerificationCommands(config, packDef),
        new_tests, timeout_sec, output_encoding, retry_once
      }),
      next_command: runPackCommand(ctx, pack, packDef, { suggestPreview: true }) ?? `${forPack(NEXT_COMMANDS.verify)} (runs global and pack commands${baseline ? ' and checks the full suite for new failures' : ''} and records exit codes); use "${forPack('grow-loop record verify --failed')} ..." only for failures found outside those commands`
    };
  }

  if (pack.status === 'REVIEW') {
    if (pack.evidence_pending) {
      return {
        action: 'EVIDENCE_INCOMPLETE', ...packInfo, ...evidenceRequest(pack),
        next_command: forPack(NEXT_COMMANDS.evidence)
      };
    }
    const nextRound = pack.review_rounds + 1;
    const reviewerInstance = resolveTierInstance(config, 'reviewer', pack);
    const { problem, review_mode } = reviewerAssessment(ctx, pack, reviewerInstance);
    if (problem) {
      pauseForReviewer(ctx, pack, reviewerInstance, problem);
      return buildNextDirective(ctx, pack, packDef);
    }
    return {
      action: 'REVIEW',
      ...packInfo,
      review_round: nextRound,
      tier: tierKey(pack.current_tier),
      tier_review_round: getTierReviews(pack) + 1,
      max_review_rounds: tierReviewLimit(pack, pack.current_tier, budgets),
      non_divergent_closure_only: isClosureReview(pack, budgets),
      blocking_severities: [...budgets.blockingSeverities],
      injected_lessons: injectedLessons('review', reviewerInstance),
      reviewer_instance: reviewerInstance,
      ...(review_mode && { review_mode }),
      read_only: true,
      previous_blocking_findings: pack.pending_blocking_findings || [],
      next_command: runPackCommand(ctx, pack, packDef, { suggestPreview: true }) ?? `${forPack(NEXT_COMMANDS.review)} (self: ${forPack(NEXT_COMMANDS.report)})`
    };
  }

  if (pack.status === 'READY_TO_COMMIT') {
    const gitWatch = checkExternalCommits(ctx, pack, packDef);
    if (gitWatch?.status === 'blocked') return buildNextDirective(ctx, pack, packDef);
    const scan = scanOutOfScopeChanges(ctx, pack, packDef);
    if (scan.files?.length || (scan.files === null && scan.git_expected)) {
      pauseForOutOfScopeChange(ctx, pack, 'READY_TO_COMMIT', scan);
      return { ...buildNextDirective(ctx, pack, packDef), ...scan.notices, ...(gitWatch && { git_watch: gitWatch }) };
    }
    return {
      action: 'COMMIT',
      ...packInfo,
      stray_files: [],
      ...scan.notices,
      ...(gitWatch && { git_watch: gitWatch }),
      approval_note: 'Local commit ONLY (git add explicit files + git commit). NEVER git push / merge / deploy without RELEASE gate.',
      next_command: `Commit locally, then call: ${forPack(NEXT_COMMANDS.commit)}`
    };
  }

  return {
    action: pack.status,
    ...packInfo
  };
}

function pauseForOutOfScopeChange(ctx, pack, resumeStatus, scan, previousGate) {
  const { stateDir, config, state } = ctx;
  const reason = ALLOWED_GATE_REASONS.OUT_OF_SCOPE_CHANGE;
  const gitUnavailable = scan.files === null && Boolean(scan.git_expected);
  const files = scan.files ?? [];
  const summary = previousGate?.summary ?? (gitUnavailable
    ? '当前无法读取 Git 工作区状态，无法确认是否存在越界改动。请先恢复 Git 仓库状态后再复查继续，或终止流程。'
    : '发现本包范围外的改动。请决定扩大范围、确认已撤掉改动、放行非本包改动或终止流程。');
  const actions = previousGate?.allowed_resume_actions ?? (gitUnavailable ? ['revert', 'abort'] : ['expand', 'revert', 'ignore', 'abort']);
  pack.gate = {
    ...createGate(reason, summary, { allowed_resume_actions: actions }),
    out_of_scope_files: files,
    resume_status: resumeStatus,
    ...(gitUnavailable && { git_unavailable: true }),
    ...(scan.notices.worktree_notice && { worktree_notice: scan.notices.worktree_notice })
  };
  pack.status = 'PAUSED_FOR_HUMAN';
  saveState(stateDir, state);
  const details = { pack_id: pack.id, gate_reason: reason, summary, resume_status: resumeStatus, files, ...(gitUnavailable && { git_unavailable: true }) };
  appendEvent(stateDir, config, { type: 'out_of_scope_detected', ...details });
  appendEvent(stateDir, config, { type: 'gate_paused', pack_id: pack.id, gate_reason: reason, summary });
}

function outOfScopeOutcome(ctx, pack, resumeStatus, scan) {
  pauseForOutOfScopeChange(ctx, pack, resumeStatus, scan);
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  return { outcome: 'paused_out_of_scope_change', gate: redactor.redactValue(pack.gate), question: buildQuestion(ctx, pack), ...scan.notices };
}

function outOfScopeGateError(ctx, pack, message = '请先处理 OUT_OF_SCOPE_CHANGE，才能继续本包。') {
  const error = new Error(message);
  error.question = buildQuestion(ctx, pack);
  return error;
}

export function getRepairRounds(pack) {
  return pack.repair_rounds ?? ((pack.tier1_repairs ?? 0) + (pack.tier2_repairs ?? 0));
}

function countRepairRound(pack) {
  // An approved extra repair can reset the tier budget without resetting the cumulative count.
  pack.repair_rounds = getRepairRounds(pack) + 1;
}

export function tierKey(tier) {
  return tier === 'tier2' ? 'tier2' : 'tier1';
}

export const TIER_LABELS = { tier1: '一档', tier2: '二档' };

// The problems a later review gives a verdict on: the last review's blocking findings, except criteria,
// which the acceptance results cover, and the non-blocking items to fix in this round.
// Each item has the `key` the report answers it by: its title, with the location added when two share a title.
export function priorReviewItems(ctx, pack) {
  if (!((pack.review_rounds ?? 0) >= 1)) return [];
  const blocking = (pack.pending_blocking_findings || [])
    .filter(({ locator }) => !String(locator ?? '').startsWith('acceptance:'))
    .map((finding) => ({ ...finding, blocking: true }));
  const inRound = inRoundTechDebt(ctx.stateDir, pack.id).map((finding) => ({ ...finding, blocking: false }));
  const items = [...blocking, ...inRound].filter(({ title }) => title);
  const repeated = (keys) => new Set(keys.filter((key, index) => keys.indexOf(key) !== index));
  const sameTitle = repeated(items.map(({ title }) => title));
  const placed = items.map((item) => sameTitle.has(item.title) && item.locator ? `${item.title}（${item.locator}）` : item.title);
  // Still the same with the location: number them in the order the review gave them.
  const samePlace = repeated(placed);
  const count = new Map();
  return items.map((item, index) => {
    const key = placed[index];
    if (!samePlace.has(key)) return { ...item, key };
    count.set(key, (count.get(key) ?? 0) + 1);
    return { ...item, key: `${key}（第 ${count.get(key)} 条）` };
  });
}

// After the first review, later reviews (tier2's included) check only open and newly introduced issues.
export function isClosureReview(pack, budgets) {
  return !pack.review_changed_questions && budgets.round2NonDivergent && (pack.review_rounds ?? 0) >= 1;
}

// Reviews are budgeted per tier, so an escalated tier gets its own reviews. A package recorded
// before 0.2.6 counted reviews per package: its reviews count against tier1, and tier2 starts at 0.
export function getTierReviews(pack, tier = pack.current_tier) {
  const key = tierKey(tier);
  if (pack[`${key}_reviews`] !== undefined) return pack[`${key}_reviews`];
  return key === 'tier1' && pack.initial_tier !== 'tier2' ? pack.review_rounds ?? 0 : 0;
}

export function tierRepairLimit(pack, tier, budgets) {
  const key = tierKey(tier);
  return pack[`${key}_repair_limit`] ?? budgets[`${key}MaxRepairs`];
}

// Review counts only go up; "再修一轮" raises this tier's limit instead.
export function tierReviewLimit(pack, tier, budgets) {
  return Math.max(budgets.maxReviewRounds, pack[`${tierKey(tier)}_review_limit`] ?? 0);
}

// "再修一轮" grants exactly one more fix, verification and review on the current tier. It counts as this
// tier's last repair, so a failure afterwards comes back to the human instead of repairing again.
function grantRepairRound(pack, budgets) {
  const key = tierKey(pack.current_tier);
  countRepairRound(pack);
  pack[`${key}_repairs`] = (pack[`${key}_repairs`] ?? 0) + 1;
  pack[`${key}_repair_limit`] = pack[`${key}_repairs`];
  pack[`${key}_review_limit`] = Math.max(tierReviewLimit(pack, key, budgets), getTierReviews(pack, key) + 1);
}

// How a package got to commit: reviewed, released by the human, completed outside the loop, or review off.
export function passedByLabel(passedBy) {
  if (!passedBy) return '无记录';
  if (passedBy.kind === 'review') {
    const withdrawn = passedBy.withdrawn ? `，撤回 ${passedBy.withdrawn} 条审错的意见` : '';
    const changed = passedBy.changed_after_review?.length
      ? `；提交的内容和审查时看到的不一样，有 ${passedBy.changed_after_review.length} 个文件：${passedBy.changed_after_review.join('、')}` : '';
    const label = passedBy.review_mode === 'same_tool' ? '同工具只读复核通过' : '审查通过';
    return `${label}（${TIER_LABELS[tierKey(passedBy.tier)]}第 ${passedBy.tier_round} 次${withdrawn}）${changed}`;
  }
  if (passedBy.kind === 'human') return `你拍板放行：${passedBy.decision || '没写原话'}`;
  if (passedBy.kind === 'external') return `在 loop 外完成：${passedBy.note}`;
  return '审查已关闭，只过了测试';
}

export function failureSourceLabel(source) {
  if (source === 'VERIFY') return '测试';
  if (source === 'IMPLEMENT') return '开发';
  return String(source).startsWith('REVIEW') ? '审查' : source;
}

function pauseForHuman(ctx, pack, gate, event = {}) {
  pack.status = 'PAUSED_FOR_HUMAN';
  pack.gate = gate;
  appendEvent(ctx.stateDir, ctx.config, {
    type: 'gate_paused', pack_id: pack.id, gate_reason: gate.reason, summary: gate.summary, ...event
  });
  saveState(ctx.stateDir, ctx.state);
}

// A blocking finding whose reviewer wrote what to do next time becomes a project card at once.
function recordReviewCard(ctx, pack, finding, { tier, tierRound, reviewer, reviewerModel, reportPath }) {
  const rule = typeof finding.rule === 'string' ? textBlock(finding.rule) : '';
  if (!rule.trim()) return null;
  const packDef = getPackDef(ctx.manifest, pack.id) ?? {};
  // Match the finding's directory, else the package's tags, else its scope; a card nothing matches is not written.
  const located = reviewCardFiles(finding.locator, packDef.scope_files, ctx.state.repo_dir);
  const tags = located.length ? [] : (packDef.tags ?? []).map(String);
  const files = located.length || tags.length ? located : (packDef.scope_files ?? []).map(String);
  if (!files.length && !tags.length) return null;
  const report = reportPath ? (repoRelativePath(reportPath, ctx.state.repo_dir) ?? reportPath) : null;
  const source = [`${pack.id} ${TIER_LABELS[tier] ?? tier}第 ${tierRound} 次审查`,
    `${reviewer}${reviewerModel ? `（${reviewerModel}）` : ''}`, report].filter(Boolean).join(' · ');
  return addProjectCard(ctx, {
    title: finding.title || '挡住的问题（没写标题）',
    do: rule,
    why: textBlock(finding.detail).trim() ? textBlock(finding.detail) : '审查员没写为什么，见出处里的审查报告。',
    files,
    tags,
    for: ['dev', 'review'],
    source
  }, { pack_id: pack.id, review_round: pack.review_rounds, by: reviewer }).id;
}

/**
 * Core 2+2 Repair & Auto-Escalation Ladder:
 * - Tier 1 up to tier1_max_repairs (default 2)
 * - Tier 1 exhausted -> auto-escalate if a Tier 2 repair remains
 * - Tier 2 up to tier2_max_repairs (default 2)
 * - Tier 2 exhausted -> PAUSED_FOR_HUMAN (BUDGET_EXCEEDED)
 */
export function applyRepairLadder(ctx, pack, source, reasonSummary) {
  const { stateDir, config } = ctx;
  const budgets = getBudgets(config);

  if (pack.current_tier === 'tier1' && pack.tier1_repairs < tierRepairLimit(pack, 'tier1', budgets)) {
    countRepairRound(pack);
    pack.tier1_repairs += 1;
    pack.status = 'IMPLEMENT';
    appendEvent(stateDir, config, {
      type: 'repair_scheduled',
      pack_id: pack.id,
      source,
      tier: 'tier1',
      instance: pack.active_instance,
      attempt: pack.tier1_repairs,
      max_attempts: tierRepairLimit(pack, 'tier1', budgets),
      summary: reasonSummary
    });
    saveState(stateDir, stateFor(ctx));
    return { outcome: 'repair_tier1', tier: 'tier1', attempt: pack.tier1_repairs };
  }

  if (pack.current_tier === 'tier1' && pack.tier2_repairs < tierRepairLimit(pack, 'tier2', budgets)) {
    const prevInstance = pack.active_instance;
    const nextInstance = resolveTierInstance(config, 'tier2');
    pack.current_tier = 'tier2';
    pack.active_instance = nextInstance;
    pack.escalated = true;
    pack.escalation_reason = `Tier 1 (${prevInstance}) failed after ${pack.tier1_repairs}/${budgets.tier1MaxRepairs} repairs (${source}): ${reasonSummary}`;
    countRepairRound(pack);
    pack.tier2_repairs += 1;
    pack.status = 'IMPLEMENT';
    // Reset native session ID when switching executor instance
    invalidateSession(pack);

    appendEvent(stateDir, config, {
      type: 'escalated_to_tier2',
      pack_id: pack.id,
      source,
      from_instance: prevInstance,
      to_instance: nextInstance,
      tier1_repairs: pack.tier1_repairs,
      tier2_attempt: pack.tier2_repairs,
      reason: pack.escalation_reason
    });
    saveState(stateDir, stateFor(ctx));
    return { outcome: 'escalated_tier2', tier: 'tier2', instance: nextInstance, attempt: pack.tier2_repairs };
  }

  // Currently on Tier 2
  if (pack.current_tier !== 'tier1' && pack.tier2_repairs < tierRepairLimit(pack, 'tier2', budgets)) {
    countRepairRound(pack);
    pack.tier2_repairs += 1;
    pack.status = 'IMPLEMENT';
    appendEvent(stateDir, config, {
      type: 'repair_scheduled',
      pack_id: pack.id,
      source,
      tier: 'tier2',
      instance: pack.active_instance,
      attempt: pack.tier2_repairs,
      max_attempts: tierRepairLimit(pack, 'tier2', budgets),
      summary: reasonSummary
    });
    saveState(stateDir, stateFor(ctx));
    return { outcome: 'repair_tier2', tier: 'tier2', attempt: pack.tier2_repairs };
  }

  // Tier 2 exhausted -> hard brake to human
  const gate = createGate(
    ALLOWED_GATE_REASONS.BUDGET_EXCEEDED,
    `${pack.id} 的修复机会用完了（一档 ${pack.tier1_repairs}/${tierRepairLimit(pack, 'tier1', budgets)}，二档 ${pack.tier2_repairs}/${tierRepairLimit(pack, 'tier2', budgets)}）。最后一次没过（${failureSourceLabel(source)}）：${reasonSummary}`,
    {
      recommended_action: 'repair',
      allowed_resume_actions: ['repair', 'commit', 'abort']
    }
  );
  gate.last_failure = { source, summary: reasonSummary };
  pauseForHuman(ctx, pack, gate);
  return { outcome: 'paused_budget_exceeded', gate: pack.gate, question: buildQuestion(ctx, pack) };
}

function stateFor(ctx) {
  return ctx.state;
}

// Keep the executor's completion sections bounded and redacted; `missing` names absent headings.
function completionRecord(config, completion, def) {
  if (!completion) return null;
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const bounded = text => {
    const chars = [...redactor.redactString(text)];
    return chars.length > 1500 ? `${chars.slice(0, 1500).join('').trimEnd()}…` : chars.join('');
  };
  const record = Object.fromEntries(Object.entries(completion.note).map(([key, text]) => [key, bounded(text)]));
  if (record.verification?.endsWith('…')) {
    const rows = acceptanceEvidenceFromNote(completion.note.verification, packAcceptance(def).map(item => item.id));
    record.criterion_evidence = [...rows].map(([id, text]) => ({ id, text: bounded(text) }));
  }
  return { ...record, missing: [...completion.missing] };
}

function evidenceRequest(pack) {
  return {
    missing: pack.evidence_pending.map(item => item.id),
    details: pack.evidence_pending,
    next_command: NEXT_COMMANDS.evidence,
    hint: '每项一行「AC1：环境、版本、操作、实际结果和可核对的记录位置」。优先复用实跑记录，不重放写操作。补证后独立只读复核。'
  };
}

const unavailableEvidence = text => /^(?:待补证|没做|no_evidence\b)/i.test(text);

// An implementation can be ready while runtime checks belong to the coordinator.
function evidenceAfterVerification(pack, def) {
  const ids = reviewedAcceptance(def).map(item => item.id);
  const note = pack.completion_note;
  const entries = note?.criterion_evidence
    ? new Map(note.criterion_evidence.map(c => [c.id, c.text]))
    : acceptanceEvidenceFromNote(note?.verification, ids);
  const supplied = acceptanceEvidenceFromNote(pack.evidence_note, ids);
  const pending = new Map((pack.evidence_pending ?? []).map(item => [item.id, item]));
  for (const [id, text] of entries) {
    if (!supplied.has(id) && !pending.has(id) && unavailableEvidence(text)) {
      pending.set(id, { id, note: text });
    }
  }
  if (pending.size) pack.evidence_pending = [...pending.values()];
  return pending.size || pack.evidence_note || ids.some(id => !entries.has(id));
}

function reverifyEvidence(ctx, pack) {
  pack.status = 'VERIFY';
  pack.review_changed_questions = true;
  pack.last_verify = null;
  pack.evidence_pending = reviewedAcceptance(getPackDef(ctx.manifest, pack.id))
    .map(({ id }) => ({ id, note: '工作树已变化，重新核对当前版本证据' }));
  delete pack.evidence_note;
  delete pack.completion_note;
  delete pack.prepared_run;
  delete pack.review_session;
  saveState(ctx.stateDir, ctx.state);
  return { outcome: 'reverify_required', pack_id: pack.id, next_command: NEXT_COMMANDS.verify };
}

export function recordEvidence(ctx, { packId, markdown }) {
  const pack = getWritablePack(ctx, packId);
  if (pack.status !== 'REVIEW' || pack.inflight_run || pack.gate) throw Error('只能在待审且未派单时补证。');
  const ids = reviewedAcceptance(getPackDef(ctx.manifest, pack.id)).map(c => c.id);
  const rows = acceptanceEvidenceFromNote(markdown, ids);
  if ([...rows.values()].some(unavailableEvidence)) throw Error('补证需要可核验的实际记录，不能填写待补证。');
  const missing = (pack.evidence_pending ?? []).filter(({ id }) => !rows.get(id));
  if (missing.length) throw Error('请补齐验收证据：' + missing.map(item => item.id).join('、'));
  if (!rows.size) throw Error('每条验收证据请单独写一行，如「AC1：实跑结果和记录位置」。');
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  const combined = new Map([...acceptanceEvidenceFromNote(pack.evidence_note, ids), ...rows]);
  const note = [...combined].map(([id, text]) => id + '：' + redactor.redactString(text)).join('\n');
  if (note.length > 16000) throw Error('证据摘要过长，请保留结果和可核验的位置。');
  const tree = snapshotReviewedTree(ctx.state.repo_dir, ctx.stateDir, ctx.state.plan_progress);
  if (pack.evidence_tree && tree !== pack.evidence_tree) return reverifyEvidence(ctx, pack);
  const needsVerification = !tree || !pack.evidence_tree;
  pack.evidence_note = note;
  delete pack.evidence_pending;
  delete pack.prepared_run;
  delete pack.review_session;
  if (needsVerification) {
    pack.status = 'VERIFY';
    pack.review_changed_questions = true;
    pack.last_verify = null;
  }
  pack.evidence_tree = tree;
  appendEvent(ctx.stateDir, ctx.config, {
    type: 'evidence_recorded', pack_id: pack.id, ids: [...rows.keys()], reverify: needsVerification, note
  });
  saveState(ctx.stateDir, ctx.state);
  return { outcome: needsVerification ? 'ready_for_verify' : 'ready_for_review', pack_id: pack.id,
    next_command: needsVerification ? NEXT_COMMANDS.verify :
      runPackCommand(ctx, pack, getPackDef(ctx.manifest, pack.id), { suggestPreview: true }) ?? NEXT_COMMANDS.review };
}

function getWritablePack(ctx, packId) {
  const { state, manifest } = ctx;
  const pack = state.packs[packId || state.active_pack_id];
  if (!pack) throw new Error('No active pack found');
  if (pack.status === 'COMMITTED') throw new Error(`Pack ${pack.id} is already committed.`);
  if (pack.gate?.reason === 'REVIEW_CAP_REACHED' && pack.gate.allowed_resume_actions?.includes('recheck')) {
    throw Error('本档审查次数已用完，请先选择追加复核或停止。');
  }
  if (state.loop_status === 'ABORTED') throw new Error('The loop was aborted.');
  if (pack.gate?.reason === ALLOWED_GATE_REASONS.OUT_OF_SCOPE_CHANGE) throw outOfScopeGateError(ctx, pack);
  if (pack.gate?.reason === ALLOWED_GATE_REASONS.EXECUTOR_BLOCKED) {
    const error = new Error('Answer the EXECUTOR_BLOCKED question before advancing this package.');
    error.question = buildQuestion(ctx, pack);
    throw error;
  }
  if (pack.gate?.infra_error === EXECUTABLE_NOT_FOUND) {
    const error = new Error(pack.gate.summary);
    error.question = buildQuestion(ctx, pack);
    throw error;
  }
  requireHandoffPreflight(pack, getPackDef(manifest, pack.id), ctx);
  return pack;
}

function completeSelfRun(ctx, pack, stage, payload, status, instance) {
  const run = pack.inflight_run;
  const cfg = ctx.config?.executors?.[instance];
  const executor = {
    executor_tool: payload.executor?.executor_tool ?? cfg?.kind ?? null,
    executor_model: payload.executor?.executor_model ?? cfg?.model ?? null,
    executor_effort: payload.executor?.executor_effort ?? cfg?.reasoning_effort ?? null
  };
  if (payload.dispatch || !run || run.kind !== 'self' || run.stage !== stage) return { executor };

  if (payload.runId && payload.runId !== run.run_id) {
    throw new Error('Pass --run-id ' + run.run_id + ' to record the dispatched self run, or omit --run-id.');
  }
  const result = readJsonSafe(path.join(run.run_dir, 'result.json'), {});
  const elapsedSeconds = result.elapsed_seconds ?? Math.max(0, (Date.now() - Date.parse(run.started_at)) / 1000);
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  for (const field of Object.keys(executor)) {
    executor[field] = payload.executor?.[field] ?? result[field] ?? executor[field];
  }
  const { note, recorded_at, ...receipt } = result;
  writeRunResult(run.run_dir, {
    ...receipt, ...executor, instance_id: run.instance, stage, kind: 'self', status,
    started_at: run.started_at, elapsed_seconds: elapsedSeconds, infra_error: payload.infraError || null
  }, redactor);
  pack.inflight_run = null;
  appendEvent(ctx.stateDir, ctx.config, {
    type: 'self_run_recorded', pack_id: pack.id, run_id: run.run_id, stage,
    instance: run.instance, status, elapsed_seconds: elapsedSeconds, ...executor
  });
  return { executor, selfRunId: run.run_id };
}

export function recordInfraFailure(ctx, pack, { instance, infraError, summary, canFallback = false, stage = 'implement' }) {
  const { stateDir, config, state } = ctx;
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const reason = redactor.redactString(summary || infraError);
  const missingExecutable = infraError === EXECUTABLE_NOT_FOUND;
  pack.infra_failures = (pack.infra_failures ?? 0) + 1;
  appendEvent(stateDir, config, {
    type: 'infra_failure',
    pack_id: pack.id,
    instance,
    error_class: infraError,
    summary: reason,
    repair_budget_consumed: false
  });

  const fallback = config?.executors?.[instance]?.fallback_instance;
  if (!missingExecutable && canFallback && config?.routing?.on_infra_failure === 'fallback' && fallback && config?.executors?.[fallback]) {
    const prev = pack.active_instance;
    pack.active_instance = fallback;
    invalidateSession(pack);
    pack.status = 'IMPLEMENT';
    appendEvent(stateDir, config, {
      type: 'infra_fallback',
      pack_id: pack.id,
      from_instance: prev,
      to_instance: pack.active_instance,
      trigger: infraError
    });
    saveState(stateDir, state);
    return { outcome: 'infra_fallback', active_instance: pack.active_instance };
  }

  const gateSummary = missingExecutable ? reason
    : redactor.redactString(`执行工具「${instance}」遇到环境问题（${infraErrorLabel(infraError)}），没有扣修复次数。`);
  const gate = createGate(ALLOWED_GATE_REASONS.INFRA_BLOCKED, gateSummary, {
    recommended_action: 'retry',
    allowed_resume_actions: ['retry', 'switch_instance', 'abort']
  });
  gate.error_class = infraError;
  gate.instance = instance;
  if (!missingExecutable) gate.tool_said = reason;
  if (missingExecutable) gate.infra_error = infraError;
  if (stage === 'review') {
    gate.resume_status = 'REVIEW';
    pack.review_instance = instance;
  }
  pauseForHuman(ctx, pack, gate, { error_class: infraError });
  return { outcome: 'paused_infra_blocked', gate: pack.gate, question: buildQuestion(ctx, pack) };
}

export function recordImplementOutcome(ctx, payload) {
  const { stateDir, config, state } = ctx;
  const pack = getWritablePack(ctx, payload.packId);
  if (pack.evidence_pending && pack.status !== 'IMPLEMENT') throw Error('本包待补证，请按 grow-loop next 继续。');
  requirePackFields(pack, getPackDef(ctx.manifest, pack.id), ctx);
  if (pack.gate?.reason === ALLOWED_GATE_REASONS.EXTERNAL_COMMIT) {
    return buildNextDirective(ctx, pack, getPackDef(ctx.manifest, pack.id));
  }
  const runTier = payload.dispatch?.tier ?? pack.current_tier;
  const selfRun = !payload.dispatch && pack.inflight_run?.kind === 'self' && pack.inflight_run.stage === 'implement'
    ? pack.inflight_run : null;
  const runInstance = payload.dispatch?.instance ?? selfRun?.instance ?? pack.active_instance;
  const canResume = runInstance === pack.active_instance && !payload.dispatch?.routeChanged && !selfRun?.route_changed;
  const runStatus = payload.infraError ? 'infra_error'
    : payload.blockedReason ? 'blocked' : (payload.passed ? 'completed' : 'failed');
  const { executor, selfRunId } = completeSelfRun(ctx, pack, 'implement', payload, runStatus, runInstance);
  const wasRepair = getRepairRounds(pack) > 0;
  delete pack.evidence_note;
  delete pack.evidence_tree;
  delete pack.continue_pending;
  if (pack.last_verify) delete pack.last_verify.repair_undo;
  if (pack.last_review) delete pack.last_review.repair_undo;

  if (payload.sessionId && canResume) rememberSession(pack, payload.sessionId, 'implement', runInstance, payload.dispatch?.sessionKey);
  const runId = payload.runId || selfRunId || null;
  if (runId) pack.last_run_id = runId;

  // Infrastructure failure immunity: NEVER consumes tier1/tier2 repair budgets
  if (payload.infraError) {
    return recordInfraFailure(ctx, pack, {
      instance: runInstance, infraError: payload.infraError, summary: payload.summary, canFallback: canResume
    });
  }

  if (payload.blockedReason) {
    const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
    const reason = redactor.redactString(payload.blockedReason);
    const characters = [...reason];
    const summary = characters.length > 800
      ? `${characters.slice(0, 800).join('').trimEnd()}…（原因已截断）`
      : reason;
    const packDef = getPackDef(ctx.manifest, pack.id);
    const parts = Object.fromEntries(Object.entries(parseBlockedParts(reason)).map(([key, value]) => {
      const chars = [...value];
      return [key, chars.length > 300 ? `${chars.slice(0, 300).join('').trimEnd()}…` : value];
    }));
    pack.status = 'PAUSED_FOR_HUMAN';
    pack.gate = {
      ...createGate(ALLOWED_GATE_REASONS.EXECUTOR_BLOCKED, summary, {
        allowed_resume_actions: ['continue', 'retry', 'approve', 'switch_instance', 'abort']
      }),
      ...parts,
      scope_files: Array.isArray(packDef?.scope_files) ? [...packDef.scope_files] : [],
      co_change_files: Array.isArray(packDef?.co_change_files) ? [...packDef.co_change_files] : []
    };
    appendEvent(stateDir, config, {
      type: 'implement_blocked', pack_id: pack.id, run_id: runId,
      tier: runTier, instance: runInstance, ...executor, summary
    });
    appendEvent(stateDir, config, {
      type: 'gate_paused', pack_id: pack.id, gate_reason: ALLOWED_GATE_REASONS.EXECUTOR_BLOCKED, summary
    });
    saveState(stateDir, state);
    return { outcome: 'paused_executor_blocked', gate: pack.gate, question: buildQuestion(ctx, pack) };
  }

  if (payload.passed) {
    const scan = scanOutOfScopeChanges(ctx, pack, getPackDef(ctx.manifest, pack.id));
    const completion = completionRecord(config, payload.completionNote, getPackDef(ctx.manifest, pack.id));
    if (completion) pack.completion_note = completion;
    else delete pack.completion_note;
    appendEvent(stateDir, config, {
      type: 'implement_completed',
      pack_id: pack.id,
      mode: wasRepair ? 'repair' : 'initial',
      tier: runTier,
      instance: runInstance,
      session_id: payload.sessionId || (canResume ? pack.last_session_id : null),
      run_id: pack.last_run_id,
      ...executor,
      summary: payload.summary || 'Implementation completed',
      ...(completion && { completion_note: completion })
    });
    // The core ideas this version was built under, recorded on the package when it is committed.
    if (ctx.manifest.core_ideas) pack.core_ideas_version_used = ctx.manifest.core_ideas.version ?? 1;
    if (scan.files?.length || (scan.files === null && scan.git_expected)) return outOfScopeOutcome(ctx, pack, 'VERIFY', scan);
    pack.status = 'VERIFY';
    saveState(stateDir, state);
    return { outcome: 'ready_for_verify', status: pack.status, ...scan.notices };
  }

  return applyRepairLadder(ctx, pack, 'IMPLEMENT', payload.summary || '开发失败（执行者没写原因）');
}

const verifyRepairFields = [
  'tier1_repairs', 'tier2_repairs', 'current_tier', 'active_instance',
  'last_session_id', 'last_session_route', 'escalated', 'escalation_reason', 'gate'
];

export function markVerificationEnvironment(ctx, packId, reason) {
  const { stateDir, config, paths } = ctx;
  const state = ctx.state = readJsonSafe(paths.statePath);
  const pack = getWritablePack(ctx, packId);
  const lastVerify = pack.last_verify;
  const undo = lastVerify?.repair_undo;
  const repairPending = pack.status === 'IMPLEMENT'
    || (pack.status === 'PAUSED_FOR_HUMAN' && pack.gate?.reason === ALLOWED_GATE_REASONS.BUDGET_EXCEEDED);
  if (!repairPending || !undo || lastVerify.passed || state.loop_status === 'ABORTED') {
    throw new Error(`Pack ${pack.id} has no verification failure eligible for --mark-env. Use it before dispatching the repair.`);
  }

  Object.assign(pack, undo.fields, { status: 'VERIFY' });
  delete lastVerify.repair_undo;
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  lastVerify.environment_reason = redactor.redactString(reason.trim());
  lastVerify.environment_retry_pending = true;
  appendEvent(stateDir, config, {
    type: 'verify_marked_environment',
    pack_id: pack.id,
    reason: lastVerify.environment_reason,
    run_dirs: lastVerify.run_dirs ?? []
  });
  saveState(stateDir, state);
  return lastVerify;
}

export function recordVerifyOutcome(ctx, payload) {
  // CLI verification runs commands asynchronously and reports into the latest state.
  if (payload.source === 'cli') ctx.state = readJsonSafe(ctx.paths.statePath);
  const { stateDir, config, state } = ctx;
  const pack = getWritablePack(ctx, payload.packId);
  const budgets = getBudgets(config);
  if (pack.evidence_pending && pack.status !== 'VERIFY') throw Error('本包待补证或返工，请按 grow-loop next 继续。');
  if (payload.source === 'cli' && 'previousVerifyAt' in payload
      && (pack.status !== 'VERIFY' || state.loop_status === 'ABORTED'
        || (pack.last_verify?.at ?? null) !== payload.previousVerifyAt)) {
    throw new Error(`Pack ${pack.id} changed during verification. The logs were saved, but the result was not recorded.`);
  }
  if (pack.gate?.reason === ALLOWED_GATE_REASONS.EXTERNAL_COMMIT) {
    return buildNextDirective(ctx, pack, getPackDef(ctx.manifest, pack.id));
  }

  // 'cli' = grow-loop ran the configured commands and checked exit codes itself;
  // 'self_reported' = the coordinator asserted the outcome via `record verify`.
  const source = payload.source === 'cli' ? 'cli' : 'self_reported';

  pack.last_verify = {
    passed: Boolean(payload.passed),
    source,
    summary: payload.summary || '',
    command: payload.command || null,
    run_dir: payload.runDir || null,
    at: new Date().toISOString()
  };
  if (source === 'cli') {
    Object.assign(pack.last_verify, {
      run_dirs: payload.runDirs ?? [],
      flaky: Boolean(payload.flaky),
      failure: payload.failure ?? null,
      environment_reason: payload.environmentReason ?? null
    });
    if (payload.baseline) pack.last_verify.baseline = payload.baseline;
  }

  appendEvent(stateDir, config, {
    type: 'verify_recorded',
    pack_id: pack.id,
    passed: Boolean(payload.passed),
    source,
    summary: payload.summary || '',
    command: payload.command || null,
    implement_run_id: pack.last_run_id ?? null,
    ...(source === 'cli' && {
      flaky: pack.last_verify.flaky,
      run_dirs: pack.last_verify.run_dirs,
      attempt_seconds: payload.attemptSeconds,
      environment_reason: pack.last_verify.environment_reason
    })
  });

  if (!payload.passed) {
    if (payload.environmentReason) {
      saveState(stateDir, state);
      return { outcome: 'verify_environment_failed', status: pack.status };
    }
    const fields = Object.fromEntries(verifyRepairFields.map((field) => [field, pack[field]]));
    fields.repair_rounds = getRepairRounds(pack);
    pack.last_verify.repair_undo = { fields };
    return applyRepairLadder(ctx, pack, 'VERIFY', payload.summary || '测试没过');
  }

  // Verify passed! Decide whether to run closing review or commit.
  if (payload.baseline) pack.last_passed_baseline_failures = payload.baseline.failures;
  else delete pack.last_passed_baseline_failures;
  if (budgets.reviewMode === 'none' && !pack.evidence_pending && !pack.evidence_note) {
    delete pack.review_changed_questions;
    pack.status = 'READY_TO_COMMIT';
    pack.passed_by = { kind: 'no_review', implement_run_id: pack.last_run_id ?? null };
    saveState(stateDir, state);
    return { outcome: 'ready_to_commit', review_skipped: true };
  }

  // Every version headed for a commit gets reviewed: the review cap is checked when a review fails.
  pack.status = 'REVIEW';
  if (evidenceAfterVerification(pack, getPackDef(ctx.manifest, pack.id))) {
    pack.evidence_tree = snapshotReviewedTree(state.repo_dir, stateDir, state.plan_progress);
  }
  saveState(stateDir, state);
  if (pack.evidence_pending) return { outcome: 'evidence_incomplete', ...evidenceRequest(pack) };
  return {
    outcome: 'ready_for_review',
    next_review_round: pack.review_rounds + 1,
    tier: tierKey(pack.current_tier),
    next_tier_review_round: getTierReviews(pack) + 1
  };
}

/**
 * Record a closing review. Trade-offs the reviewer leaves to the human (`choices`) are asked one by one
 * before anything more is built: after a pass, an answer that keeps the current way goes to commit and any
 * other answer brings one more version and review on this tier without a repair charge; after a failure,
 * the answers go into the repair brief.
 */
export function recordReviewOutcome(ctx, payload) {
  const packId = payload.packId || ctx.state.active_pack_id;
  const before = ctx.state.packs[packId]?.review_rounds;
  const result = recordReviewResult(ctx, payload);
  const pack = ctx.state.packs[packId];
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  if (!pack || pack.review_rounds === before) return result;
  if (!choices.length) return askChoice(ctx, pack, pack.status) ?? result;
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  const fresh = redactor.redactValue(choices).map((choice) => ({ ...choice, review_round: pack.review_rounds }));
  pack.pending_choices = [...(pack.pending_choices ?? []).filter(old =>
    !old.answer && !fresh.some(choice => choice.title === old.title)), ...fresh];
  pack.last_review.choices = pack.pending_choices.map(({ title }) => title);
  appendEvent(ctx.stateDir, ctx.config, {
    type: 'choices_raised', pack_id: pack.id, review_round: pack.review_rounds, titles: pack.last_review.choices
  });
  saveState(ctx.stateDir, ctx.state);
  return { ...result, ...(askChoice(ctx, pack, pack.status) ?? {}) };
}

// Stop at the next unanswered trade-off while the package would go on to be built or committed.
function askChoice(ctx, pack, resumeStatus) {
  const index = (pack.pending_choices ?? []).findIndex((choice) => !choice.answer);
  if (index === -1 || !['IMPLEMENT', 'READY_TO_COMMIT'].includes(resumeStatus)) return null;
  const choice = pack.pending_choices[index];
  const gate = createGate(ALLOWED_GATE_REASONS.CHOICE_NEEDED, `审查员认为「${choice.title}」是取舍，要你定`, {
    recommended_action: choice.recommended ?? null,
    allowed_resume_actions: [...choice.options.map(({ id }) => id), 'other']
  });
  Object.assign(gate, { resume_status: resumeStatus, choice_index: index });
  pauseForHuman(ctx, pack, gate);
  return { outcome: 'paused_choice_needed', gate: pack.gate, question: buildQuestion(ctx, pack) };
}

function answerChoice(ctx, pack, act, decision) {
  const { gate } = pack;
  const choice = pack.pending_choices?.[gate.choice_index];
  if (!choice) throw new Error('这条「要你定」已经答过了。请重新运行 grow-loop status --format shell。');
  const picked = choice.options.find(({ id }) => id === act);
  const words = typeof decision === 'string' ? decision.trim() : '';
  if (!picked && act !== 'other') throw new Error(`请从这些选项里选：${[...choice.options.map(({ id }) => id), 'other'].join('、')}。`);
  if (!picked && !words) throw new Error('选「另一种」要写你想要的做法（--text）。');
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  const at = new Date().toISOString();
  const label = picked?.label ?? `另一种：${redactor.redactString(words)}`;
  recordGateResume(ctx, pack, act, decision, null);
  choice.answer = { id: act, at };
  (pack.choice_answers ??= []).push({
    title: choice.title, label, decision: words ? redactor.redactString(words) : null,
    review_round: choice.review_round, keeps_current: Boolean(picked && picked.id === choice.current), at
  });
  // The answer also stands among the package's decisions, verbatim, for every later brief.
  (pack.decisions ??= []).push({
    gate_reason: ALLOWED_GATE_REASONS.CHOICE_NEEDED, action: act,
    decision: `你选：${label}${words && picked ? `\n你的原话：${redactor.redactString(words)}` : ''}`, at, questions: [choice.title]
  });
  appendEvent(ctx.stateDir, ctx.config, {
    type: 'choice_answered', pack_id: pack.id, title: choice.title, picked: act, label, decision: words ? redactor.redactString(words) : null
  });
  const resumeStatus = gate.resume_status;
  pack.gate = null;
  const next = askChoice(ctx, pack, resumeStatus);
  if (next) return { ...next, outcome: 'choice_answered', pack_id: pack.id };

  delete pack.pending_choices;
  if (resumeStatus === 'READY_TO_COMMIT') {
    pack.status = 'READY_TO_COMMIT';
    const settled = settleChoicesOnPass(ctx, pack, choice.review_round);
    if (settled) return settled;
    saveState(ctx.stateDir, ctx.state);
    return { outcome: 'ready_to_commit', pack_id: pack.id, kept_current: true };
  }
  pack.status = 'IMPLEMENT';
  saveState(ctx.stateDir, ctx.state);
  return { outcome: 'resumed_implement', pack_id: pack.id, active_instance: pack.active_instance };
}

/**
 * For a package that passed its review: ask a trade-off still open, or, when an answer of that review
 * chose another way, send it back for one more version and review on this tier, not a repair.
 * Returns null when it can go to commit.
 */
function settleChoicesOnPass(ctx, pack, round) {
  const asked = askChoice(ctx, pack, 'READY_TO_COMMIT');
  if (asked) return asked;
  const answers = (pack.choice_answers ?? []).filter(({ review_round: answered }) => answered === round);
  if (answers.every(({ keeps_current: kept }) => kept)) return null;
  const key = tierKey(pack.current_tier);
  pack[`${key}_review_limit`] = tierReviewLimit(pack, key, getBudgets(ctx.config)) + 1;
  delete pack.passed_by;
  delete pack.reviewed_tree;
  pack.status = 'IMPLEMENT';
  saveState(ctx.stateDir, ctx.state);
  return { outcome: 'resumed_implement', pack_id: pack.id, active_instance: pack.active_instance };
}

function requestEvidence(ctx, pack, budgets) {
  const tier = tierKey(pack.current_tier);
  pack.status = 'REVIEW';
  if (getTierReviews(pack) >= tierReviewLimit(pack, tier, budgets)) {
    const gate = createGate(ALLOWED_GATE_REASONS.REVIEW_CAP_REACHED,
      '本档审查次数已用完，仅缺验收证据：' + pack.evidence_pending.map(c => c.id).join('、'),
      { recommended_action: 'recheck', allowed_resume_actions: ['recheck', 'abort'] });
    gate.tier = tier;
    pauseForHuman(ctx, pack, gate);
    return { outcome: 'paused_review_cap_reached', gate, question: buildQuestion(ctx, pack) };
  }
  saveState(ctx.stateDir, ctx.state);
  return { outcome: 'evidence_incomplete', ...evidenceRequest(pack) };
}

function recordReviewResult(ctx, payload) {
  const { stateDir, config, state } = ctx;
  const pack = getWritablePack(ctx, payload.packId);
  if (pack.gate?.reason === ALLOWED_GATE_REASONS.EXTERNAL_COMMIT) {
    return buildNextDirective(ctx, pack, getPackDef(ctx.manifest, pack.id));
  }
  const budgets = getBudgets(config);
  // The problems this review answers in prior, read before the review changes them.
  const priorItems = priorReviewItems(ctx, pack);
  if (pack.evidence_pending) throw Error('需先完成返工或补证，请按 grow-loop next 继续。');
  if (pack.review_changed_questions && pack.status !== 'REVIEW') {
    throw new Error('需求问题已变化，请先完成重新验证。');
  }
  if (payload.reportPath && (pack.status !== 'REVIEW' ||
    (payload.reviewRound !== undefined && payload.reviewRound !== pack.review_rounds + 1))) {
    throw new Error(`Pack ${pack.id} is no longer awaiting this review. Check "grow-loop next" before recording a report.`);
  }
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const { blockingSeverities } = budgets;
  const selfReviewer = pack.inflight_run?.kind === 'self' && pack.inflight_run.stage === 'review'
    ? pack.inflight_run.instance : null;
  const reviewer = payload.reviewer || selfReviewer || resolveTierInstance(config, 'reviewer', pack);
  const { problem, review_mode } = reviewerAssessment(ctx, pack, reviewer);
  if (problem) throw new Error(`审查结果没记：${problem}`);
  const reviewMeta = review_mode ? { review_mode } : {};
  // The model on record is the one registered for this reviewer, not one typed in with the report.
  const reviewerKind = String(config.executors[reviewer].kind).toLowerCase();
  const requiresDispatch = cfg => cfg?.local_tool || ['acp','auto'].includes(String(cfg?.kind).toLowerCase());
  const assigned = config.executors[resolveTierInstance(config, 'reviewer', pack)];
  if (review_mode) {
    if (payload.dispatch?.review_mode !== review_mode || payload.dispatch.instance !== reviewer) {
      throw new Error('同工具复核只接受本次只读派单产生的报告。');
    }
    const id = payload.dispatch.sessionId;
    if (id && (pack.last_session_id === id || pack.review_session?.id === id ||
        readEvents(ctx.paths.eventsPath).some(e => e.pack_id === pack.id && e.run_id !== payload.runId && e.session_id === id))) {
      throw new Error('同工具复核返回了本包已使用的会话，未采纳报告。');
    }
  }
  if ((requiresDispatch(config.executors[reviewer]) || requiresDispatch(assigned)) &&
      (!payload.dispatch || payload.executor?.executor_tool !== reviewerKind)) {
    throw new Error('独立审查只接受本次只读派单产生的报告。');
  }
  const registeredModel = config.executors[reviewer].model;
  const claimedModel = payload.executor?.executor_model ?? payload.reviewerModel;
  if (claimedModel && claimedModel !== registeredModel) {
    throw new Error(`审查结果没记：审查员「${reviewer}」登记的模型是 ${registeredModel}，报告写的是 ${claimedModel}，对不上。`);
  }
  const { executor, selfRunId } = completeSelfRun(ctx, pack, 'review', payload, 'completed', selfReviewer || reviewer);
  const reviewedTree = snapshotReviewedTree(state.repo_dir, stateDir, state.plan_progress);
  if (pack.evidence_note && pack.evidence_tree && reviewedTree !== pack.evidence_tree) {
    return reverifyEvidence(ctx, pack);
  }
  const reviewerModel = registeredModel;
  const summary = redactor.redactString(payload.summary || '');

  delete pack.review_instance;
  const tier = tierKey(pack.current_tier);
  const tierRound = getTierReviews(pack, tier) + 1;
  pack[`${tier}_reviews`] = tierRound;
  pack.review_rounds += 1;
  delete pack.review_changed_questions;
  const acceptance = Array.isArray(payload.acceptance) ? redactor.redactValue(payload.acceptance) : null;
  // A criterion that failed or lacks evidence blocks the package, listed before the reviewer's own findings.
  const acceptanceSeverity = blockingSeverities.has('HIGH') ? 'HIGH' : blockingSeverities.values().next().value ?? 'HIGH';
  const missing = (acceptance ?? []).filter(({ result }) => result === 'no_evidence');
  const acceptanceFindings = (acceptance ?? []).filter(({ result }) => result === 'fail').map(({ id, note, evidence }) => ({
    severity: acceptanceSeverity,
    title: `${id} 没过`,
    locator: `acceptance:${id}`,
    ...((note || evidence) && { detail: note || evidence })
  }));
  const findings = Array.isArray(payload.findings) ? payload.findings : [];
  // A criterion that did not pass blocks whatever the severity settings say.
  const blocking = [...acceptanceFindings];
  const nonBlocking = [];

  for (const f of findings) {
    const sev = String(f.severity || 'LOW').toUpperCase();
    if (blockingSeverities.has(sev)) {
      blocking.push({ ...redactor.redactValue(f), severity: sev });
    } else {
      nonBlocking.push({ ...f, severity: sev });
    }
  }

  // A blocking finding from the last review that the reviewer says is still open blocks again.
  const prior = Array.isArray(payload.prior) ? redactor.redactValue(payload.prior) : null;
  const priorByKey = new Map(priorItems.map((item) => [item.key, item]));
  const reopened = (prior ?? []).filter(({ result }) => result === 'open')
    .map(({ title }) => priorByKey.get(title))
    .filter((item) => item?.blocking && !blocking.some(({ title, locator }) => title === item.title && locator === item.locator))
    .map(({ blocking: _blocking, key: _key, ...finding }) => finding);
  blocking.push(...reopened);

  // A legacy --verdict fail without findings still needs a configured blocking severity.
  const rawVerdictLower = String(payload.verdict || '').toLowerCase();
  if (rawVerdictLower === 'fail' && findings.length === 0 && !acceptanceFindings.length && !missing.length && !prior && blockingSeverities.size) {
    blocking.push({
      severity: blockingSeverities.has('HIGH') ? 'HIGH' : blockingSeverities.values().next().value,
      title: summary || `第 ${pack.review_rounds} 次审查没过，审查员没写具体问题`,
      detail: summary
    });
  }

  const blockingCount = blocking.length + missing.length;
  const effectivePass = blockingCount === 0;
  const verdictNormalized = effectivePass ? 'PASS' : 'FAIL';
  // Only the reviewer's own word marks an earlier item fixed, and the record says which review gave it.
  const priorVerdicts = prior && prior.map(({ title, result }) => {
    const item = priorByKey.get(title);
    return [item?.title ?? title, item?.locator ?? null, result];
  });
  const confirmedBy = `${pack.id} ${TIER_LABELS[tier] ?? tier}第 ${tierRound} 次审查`;
  const debtCount = recordReviewTechDebt(stateDir, config, pack.id, pack.review_rounds, nonBlocking, effectivePass,
    { prior: priorVerdicts, confirmedBy });

  const reviewRunId = payload.runId || selfRunId || null;
  // Only a report accepted by the review parser can seed the next automatic recheck.
  if (!review_mode && payload.dispatch?.sessionId && !payload.dispatch.routeChanged) {
    rememberSession(pack, payload.dispatch.sessionId, 'review', reviewer, payload.dispatch.sessionKey);
  } else {
    delete pack.review_session;
  }
  pack.last_review = {
    ...reviewMeta,
    round: pack.review_rounds,
    tier,
    tier_round: tierRound,
    run_id: reviewRunId,
    reviewer: redactor.redactString(reviewer),
    reviewer_model: redactor.redactString(reviewerModel || null),
    verdict: verdictNormalized,
    raw_verdict: String(payload.verdict || '').toUpperCase(),
    blocking_count: blockingCount,
    non_blocking_count: nonBlocking.length,
    summary,
    ...(acceptance && { acceptance }),
    ...(prior && { prior }),
    at: new Date().toISOString()
  };

  appendEvent(stateDir, config, {
    type: 'review_recorded',
    ...reviewMeta,
    ...(review_mode && payload.dispatch.sessionId && { session_id: payload.dispatch.sessionId }),
    pack_id: pack.id,
    round: pack.review_rounds,
    tier,
    tier_round: tierRound,
    max_rounds: tierReviewLimit(pack, tier, budgets),
    reviewer: pack.last_review.reviewer,
    reviewer_model: pack.last_review.reviewer_model,
    run_id: reviewRunId,
    implement_run_id: pack.last_run_id ?? null,
    ...executor,
    verdict: verdictNormalized,
    blocking_count: blockingCount,
    non_blocking_count: nonBlocking.length,
    tech_debt_recorded: debtCount,
    summary,
    ...(acceptance && { acceptance }),
    ...(prior && { prior })
  });

  if (effectivePass) {
    pack.pending_blocking_findings = [];
    pack.status = 'READY_TO_COMMIT';
    pack.passed_by = { kind: 'review', ...reviewMeta, tier, tier_round: tierRound, review_run_id: reviewRunId, implement_run_id: pack.last_run_id ?? null };
    pack.reviewed_tree = reviewedTree;
    saveState(stateDir, state);
    return {
      outcome: 'review_passed',
      tech_debt_recorded: debtCount,
      severity_floor_overridden: rawVerdictLower === 'fail'
    };
  }

  pack.pending_blocking_findings = blocking;
  if (missing.length) {
    pack.evidence_pending = missing;
    pack.evidence_tree = reviewedTree;
    if (!blocking.length) return requestEvidence(ctx, pack, budgets);
  }
  // What the failed review changes from here on, so withdrawing all its blocking findings can undo it.
  const undoFields = Object.fromEntries(verifyRepairFields.map((field) => [field, pack[field]]));
  pack.last_review.repair_undo = {
    fields: { ...undoFields, repair_rounds: getRepairRounds(pack) }, lesson_ids: [], reviewed_tree: reviewedTree,
    non_blocking: redactor.redactValue(nonBlocking),
    prior: priorVerdicts,
    confirmed_by: confirmedBy
  };
  for (const bf of blocking) {
    // A problem only carried over as still open keeps the card of the review that found it.
    const cardId = reopened.includes(bf) ? bf.lesson_id ?? null : recordReviewCard(ctx, pack, bf, {
      tier, tierRound, reviewer: pack.last_review.reviewer, reviewerModel: pack.last_review.reviewer_model, reportPath: payload.reportPath
    });
    if (cardId) bf.lesson_id = cardId;
    pack.last_review.repair_undo.lesson_ids.push(cardId);
  }

  // This tier used its reviews: escalate to tier2, which brings its own reviews, or ask the human.
  if (tierRound >= tierReviewLimit(pack, tier, budgets)) {
    if (tier === 'tier1' && pack.tier2_repairs < tierRepairLimit(pack, 'tier2', budgets)) {
      const prev = pack.active_instance;
      const next = resolveTierInstance(config, 'tier2');
      pack.current_tier = 'tier2';
      pack.active_instance = next;
      pack.escalated = true;
      pack.escalation_reason = `一档的 ${tierRound} 次审查都没过，还剩 ${blocking.length} 条挡住的问题`;
      countRepairRound(pack);
      pack.tier2_repairs += 1;
      invalidateSession(pack);
      pack.status = 'IMPLEMENT';
      appendEvent(stateDir, config, {
        type: 'escalated_to_tier2',
        pack_id: pack.id,
        source: 'REVIEW_CAP',
        from_instance: prev,
        to_instance: next,
        blocking_count: blocking.length,
        reason: pack.escalation_reason
      });
      saveState(stateDir, state);
      return { outcome: 'escalated_tier2_on_review_cap', blocking_count: blocking.length };
    }

    const gate = createGate(
      ALLOWED_GATE_REASONS.REVIEW_CAP_REACHED,
      `${pack.id} ${TIER_LABELS[tier]}的 ${tierRound} 次审查都没过，还剩 ${blocking.length} 条挡住的问题。`,
      {
        recommended_action: 'repair',
        allowed_resume_actions: ['repair', 'commit', 'abort']
      }
    );
    gate.tier = tier;
    pauseForHuman(ctx, pack, gate, { blocking_count: blocking.length });
    return { outcome: 'paused_review_cap_reached', blocking_count: blocking.length, gate: pack.gate, question: buildQuestion(ctx, pack) };
  }

  // Review round 1 failed -> enter standard 2+2 repair ladder
  return applyRepairLadder(
    ctx,
    pack,
    `REVIEW_R${pack.review_rounds}`,
    summary || `第 ${pack.review_rounds} 次审查有 ${blocking.length} 条挡住的问题`
  );
}

function advanceAfterCompletion({ state, stateDir, manifest }) {
  const nextId = selectActivePack(state, manifest);
  state.active_pack_id = nextId;
  state.loop_status = nextId ? 'RUNNING' : 'COMPLETED';
  saveState(stateDir, state);
  return nextId;
}

function updateVerificationBaseline(ctx, pack) {
  const { stateDir, config, paths } = ctx;
  if (!config?.verification?.baseline || !pack.last_passed_baseline_failures) return;
  const baseline = readVerificationBaseline(paths.baselinePath);
  if (!baseline) return;
  const remaining = new Set(pack.last_passed_baseline_failures);
  const removed = baseline.failures.filter((name) => !remaining.has(name));
  if (!removed.length) return;
  const failures = baseline.failures.filter((name) => remaining.has(name));
  writeJsonAtomic(paths.baselinePath, { ...baseline, failures });
  appendEvent(stateDir, config, { type: 'baseline_updated', pack_id: pack.id, removed });
}

/**
 * Withdraw a blocking review finding the coordinator can show is wrong, before the repair is dispatched.
 * The evidence is checked here: the file the finding points to does not exist, or the quoted lines that
 * answer it are lines this package added. Withdrawing every blocking finding undoes the failed review's
 * repair charge and sends the package to commit; a partial withdrawal leaves the repair without them.
 */
export function withdrawFinding(ctx, { packId, index, reason, missingLocator, quoteFile }) {
  const { stateDir, config, state } = ctx;
  const pack = getWritablePack(ctx, packId);
  const packDef = getPackDef(ctx.manifest, pack.id);
  const undo = pack.last_review?.repair_undo;
  // Also while the review's trade-offs wait for the human before the repair.
  const atCap = pack.status === 'PAUSED_FOR_HUMAN'
    && ([ALLOWED_GATE_REASONS.REVIEW_CAP_REACHED, ALLOWED_GATE_REASONS.BUDGET_EXCEEDED].includes(pack.gate?.reason)
      || (pack.gate?.reason === ALLOWED_GATE_REASONS.CHOICE_NEEDED && pack.gate.resume_status === 'IMPLEMENT'));
  if (!undo || !(pack.status === 'IMPLEMENT' || atCap) || pack.inflight_run) {
    throw new Error(`${pack.id} 现在没有可以撤回的审查意见：只能在审查没过、还没派修复之前撤回。`);
  }
  const findings = pack.pending_blocking_findings ?? [];
  const finding = findings[index - 1];
  if (!Number.isInteger(index) || !finding) throw new Error(`没有第 ${index} 条挡住的问题；现在一共 ${findings.length} 条。`);
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  let evidence;
  if (missingLocator) {
    const locator = String(finding.locator ?? '').trim();
    if (!locator || locator.startsWith('acceptance:')) throw new Error('这条意见没写文件位置，不能用「文件不存在」撤回。');
    const file = locator.split('#')[0].replace(/:\d+(?:[-:]\d+)?$/, '').trim();
    const relative = repoRelativePath(file, state.repo_dir);
    if (relative !== null && fs.existsSync(path.join(state.repo_dir, relative))) {
      throw new Error(`这个文件存在，不能用这个理由撤：${redactor.redactString(relative)}`);
    }
    const atStart = relative !== null && ((pack.base_commit && existedAtCommit(state.repo_dir, pack.base_commit, relative))
      || Object.hasOwn(pack.start_worktree ?? {}, relative));
    if (atStart) {
      throw new Error(`这个文件开工时还在，是本包删掉的，不能用这个理由撤：${redactor.redactString(relative)}`);
    }
    // A bare name could be a symbol, so only a path with a directory part counts as a missing file.
    if (!/[\\/]/.test(file)) throw new Error(`「${redactor.redactString(locator)}」不像文件路径（要带目录，比如 src/a.js），不能用「文件不存在」撤回。`);
    evidence = { kind: 'missing_locator', detail: `文件不存在：${file}` };
  } else {
    let quoted;
    try {
      quoted = fs.readFileSync(quoteFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    } catch {
      throw new Error('--diff-quote 要指向一个能读的文件，里面贴本包改动里的几行。');
    }
    if (!quoted.length) throw new Error('--diff-quote 的文件是空的，贴上本包改动里反驳这条意见的几行。');
    const added = readPackageAddedLines(ctx, pack, packDef);
    if (added === null) throw new Error('Git 读不到本包的改动，没法核对贴的这几行。');
    // A line copied from a diff may keep its leading +.
    const missing = quoted.filter((line) => !added.has(line) && !(line.startsWith('+') && added.has(line.slice(1).trim())));
    if (missing.length) throw new Error(`贴的这几行不在本包的改动里：${redactor.redactString(missing.slice(0, 3).join(' / '))}`);
    evidence = { kind: 'diff_quote', detail: redactor.redactString(quoted.join('\n')) };
  }

  const withdrawn = {
    finding: redactor.redactValue({ severity: finding.severity, title: finding.title, locator: finding.locator ?? null }),
    reason: redactor.redactString(reason), evidence, review_round: pack.last_review.round, at: new Date().toISOString()
  };
  pack.withdrawn_findings = [...(pack.withdrawn_findings ?? []), withdrawn];
  pack.pending_blocking_findings = findings.filter((_, position) => position !== index - 1);
  // The card written for a wrong finding goes with it.
  const [lessonId] = undo.lesson_ids?.splice(index - 1, 1) ?? [];
  if (lessonId) deleteProjectCard(ctx, lessonId, { pack_id: pack.id, reason: 'finding_withdrawn' });
  appendEvent(stateDir, config, { type: 'finding_withdrawn', pack_id: pack.id, ...withdrawn });

  if (pack.pending_blocking_findings.length) {
    saveState(stateDir, state);
    return { outcome: 'finding_withdrawn', pack_id: pack.id, remaining: pack.pending_blocking_findings.length, withdrawn };
  }
  // Nothing blocks any more: the review passed once the wrong findings are set aside.
  Object.assign(pack, undo.fields);
  delete pack.last_review.repair_undo;
  pack.gate = null;
  if (pack.evidence_pending) return requestEvidence(ctx, pack, getBudgets(config));
  pack.status = 'READY_TO_COMMIT';
  const count = pack.withdrawn_findings.filter(({ review_round: round }) => round === pack.last_review.round).length;
  pack.passed_by = {
    kind: 'review', tier: pack.last_review.tier, tier_round: pack.last_review.tier_round, withdrawn: count,
    ...(pack.last_review.review_mode && { review_mode: pack.last_review.review_mode }),
    review_run_id: pack.last_review.run_id ?? null, implement_run_id: pack.last_run_id ?? null
  };
  pack.reviewed_tree = undo.reviewed_tree ?? null;
  recordReviewTechDebt(stateDir, config, pack.id, pack.last_review.round, undo.non_blocking ?? [], true,
    { prior: undo.prior ?? null, confirmedBy: undo.confirmed_by ?? null });
  appendEvent(stateDir, config, { type: 'review_passed_after_withdrawal', pack_id: pack.id, round: pack.last_review.round, withdrawn: count });
  // The review now counts as passed, so its trade-offs are settled the way a pass settles them.
  const settled = settleChoicesOnPass(ctx, pack, pack.last_review.round);
  if (settled) return { ...settled, withdrawn: count };
  saveState(stateDir, state);
  return { outcome: 'review_passed', pack_id: pack.id, withdrawn: count };
}

export function recordCommitOutcome(ctx, payload) {
  const { stateDir, config, state } = ctx;
  const pack = getWritablePack(ctx, payload.packId);
  if ((pack.evidence_pending || pack.evidence_note) && pack.status !== 'READY_TO_COMMIT') {
    throw Error('验收补证尚未完成独立复核，请按 grow-loop next 继续。');
  }
  if (pack.questions_changed || pack.review_changed_questions) {
    throw new Error('需求问题已变化，请先按 grow-loop next 完成验证和审查。');
  }
  const packDef = getPackDef(ctx.manifest, pack.id);
  if (pack.gate?.reason === ALLOWED_GATE_REASONS.EXTERNAL_COMMIT) return buildNextDirective(ctx, pack, packDef);
  const changedFiles = readCommitFiles(state.repo_dir, payload.sha);
  if (payload.fromGit && changedFiles === null) throw new Error('Git 无法列出本次提交改动的文件。请恢复 Git 检查后重新登记。');
  const scope = scanCommitScope(ctx, pack, packDef, changedFiles);
  if (scope.files.length) {
    const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
    const files = scope.files.map((file) => `- ${redactor.redactString(file)}`).join('\n');
    throw new Error(`本次提交包含未批准的范围外文件。\n${files}\n把这些文件撤出提交后重新提交再登记。要保留它们，需要人先同意扩范围。`);
  }
  const gitWatch = checkExternalCommits(ctx, pack, packDef, payload.sha);
  if (gitWatch?.status === 'blocked') return buildNextDirective(ctx, pack, packDef);

  updateVerificationBaseline(ctx, pack);
  if (pack.passed_by?.kind === 'review' && pack.reviewed_tree && changedFiles) {
    const changed = differencesFromReviewed(ctx, pack, packDef, payload.sha, changedFiles);
    if (changed?.length) pack.passed_by.changed_after_review = changed;
  }
  delete pack.reviewed_tree;
  pack.commit = {
    sha: payload.sha,
    message: payload.message || '',
    files: Number(payload.files || 0),
    insertions: Number(payload.insertions || 0),
    deletions: Number(payload.deletions || 0),
    ...(changedFiles && { changed_files: changedFiles }),
    pushed: false,
    committed_at: new Date().toISOString()
  };
  pack.status = 'COMMITTED';
  pack.completed_at = new Date().toISOString();
  pack.gate = null;
  // Which version of the core ideas the package was built under (its last implementation), for the report after a change.
  if (ctx.manifest.core_ideas) pack.core_ideas_version = pack.core_ideas_version_used ?? ctx.manifest.core_ideas.version ?? 1;

  deferInRoundTechDebt(stateDir, pack.id);

  appendEvent(stateDir, config, {
    type: 'pack_committed',
    pack_id: pack.id,
    tier: pack.current_tier,
    instance: pack.active_instance,
    implement_run_id: pack.last_run_id ?? null,
    passed_by: pack.passed_by ?? null,
    commit: pack.commit
  });

  const nextId = advanceAfterCompletion(ctx);

  return {
    outcome: 'committed',
    committed_pack: pack.id,
    next_pack_id: nextId,
    loop_status: state.loop_status,
    ...(gitWatch && { git_watch: gitWatch }),
    ...(payload.fromGit && scope.notices)
  };
}

export function recordExternalCompletion(ctx, { packId, note }) {
  const { stateDir, config, state } = ctx;
  if (typeof packId !== 'string' || !packId.trim()) throw new Error('Specify a non-empty --pack.');
  const reason = typeof note === 'string' ? note.trim() : '';
  if (!reason) throw new Error('Specify a non-empty --note.');
  if (!state.pack_order.includes(packId)) throw new Error('Work package not found. Check --pack.');
  const pack = state.packs[packId];
  if (pack.evidence_pending || pack.evidence_note) throw Error('验收补证尚未完成独立复核，请按 grow-loop next 继续。');
  if (pack.status === 'COMMITTED') throw new Error(`Pack ${pack.id} is already committed.`);
  if (state.loop_status === 'ABORTED') throw new Error('The loop was aborted.');
  if (pack.gate?.reason === ALLOWED_GATE_REASONS.OUT_OF_SCOPE_CHANGE) throw outOfScopeGateError(ctx, pack);
  if (!['PENDING', 'PAUSED_FOR_HUMAN'].includes(pack.status)) {
    throw new Error(`Pack ${pack.id} is in ${pack.status}. Continue the normal workflow to "grow-loop record commit --from-git", or use "grow-loop resume" if the pack pauses.`);
  }
  const run = pack.inflight_run;
  if (dispatchStillRunning(run) || (run?.kind === 'self' && !run.route_changed)) {
    throw new Error(`Pack ${pack.id} has an active dispatch. Finish the dispatch before recording external completion.`);
  }

  const at = new Date().toISOString();
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  pack.completed_externally = { note: redactor.redactString(reason), at };
  pack.passed_by = { kind: 'external', note: pack.completed_externally.note };
  pack.status = 'COMMITTED';
  pack.completed_at = at;
  if (ctx.manifest.core_ideas) pack.core_ideas_version = ctx.manifest.core_ideas.version ?? 1;
  pack.commit = null;
  pack.gate = null;
  pack.inflight_run = null;
  pack.prepared_run = null;
  appendEvent(stateDir, config, { type: 'pack_completed_externally', pack_id: pack.id, note: reason, ts: at });

  const nextId = advanceAfterCompletion(ctx);
  return {
    outcome: 'completed_externally',
    pack_id: pack.id,
    completed_externally: pack.completed_externally,
    next_pack_id: nextId,
    loop_status: state.loop_status
  };
}

function recordGateResume(ctx, pack, action, decision, instance) {
  appendEvent(ctx.stateDir, ctx.config, {
    type: 'gate_resumed', pack_id: pack.id, gate_reason: pack.gate?.reason || 'UNKNOWN',
    action, decision: decision || '', switch_instance: instance || null
  });
}

function resumeOutOfScopeChange(ctx, pack, packDef, action, decision) {
  const { stateDir, config, state } = ctx;
  const gate = pack.gate;
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  let previousIgnore;
  if (action === 'expand') {
    if (typeof decision !== 'string' || !decision.trim()) {
      throw outOfScopeGateError(ctx, pack, '扩大范围需要填写非空的 --decision 原话。');
    }
    const files = gate.out_of_scope_files.map(({ path: file }) => file);
    const previousApproval = { approved_out_of_scope: pack.approved_out_of_scope, decisions: pack.decisions };
    pack.approved_out_of_scope = [...new Set([...(previousApproval.approved_out_of_scope ?? []), ...files])];
    pack.decisions = [...(previousApproval.decisions ?? []), {
      gate_reason: gate.reason, action, decision: redactor.redactString(decision), at: new Date().toISOString()
    }];
    try {
      expandPackScope(ctx, packDef, files, decision, { gate_reason: gate.reason });
    } catch (error) {
      Object.assign(pack, previousApproval);
      throw error;
    }
  } else if (action === 'ignore') {
    if (typeof decision !== 'string' || !decision.trim()) {
      throw outOfScopeGateError(ctx, pack, '放行非本包改动需要填写非空的 --decision 原话。');
    }
    const snapshot = readWorktreeSnapshot(state.repo_dir, gate.out_of_scope_files.map(({ path: file }) => file));
    if (snapshot === null) throw outOfScopeGateError(ctx, pack, 'Git 无法读取当前工作区内容，无法放行这些改动。');
    previousIgnore = { start_worktree: pack.start_worktree, decisions: pack.decisions, gate, status: pack.status };
    pack.start_worktree = { ...pack.start_worktree, ...snapshot };
    pack.decisions = [...(pack.decisions ?? []), {
      gate_reason: gate.reason, action, decision: redactor.redactString(decision), at: new Date().toISOString()
    }];
  }

  try {
    const scan = scanOutOfScopeChanges(ctx, pack, getPackDef(ctx.manifest, pack.id));
    if (action === 'ignore' && scan.notices.worktree_notice) {
      throw outOfScopeGateError(ctx, pack, 'Git 无法复查当前工作区内容，无法放行这些改动。');
    }
    if (action === 'revert') {
      if (scan.files === null) throw outOfScopeGateError(ctx, pack, 'Git 无法读取当前工作区，无法确认越界改动已撤掉。');
      if (scan.files.length) {
        if (!isDeepStrictEqual(scan.files, gate.out_of_scope_files)) {
          pauseForOutOfScopeChange(ctx, pack, gate.resume_status, scan, gate);
        }
        const files = scan.files.map(({ path: file }) => redactor.redactString(file)).join('、');
        throw outOfScopeGateError(ctx, pack, `仍有范围外的改动。请撤掉这些改动后再继续：${files}`);
      }
    }

    recordGateResume(ctx, pack, action, decision);
    if (scan.files === null && scan.git_expected) {
      throw outOfScopeGateError(ctx, pack, 'Git 仍无法读取当前工作区，无法确认是否存在越界改动。');
    }
    if (scan.files?.length) return outOfScopeOutcome(ctx, pack, gate.resume_status, scan);
    pack.gate = null;
    pack.status = gate.resume_status;
    saveState(stateDir, state);
    const outcome = pack.status === 'VERIFY' ? 'ready_for_verify' : 'ready_to_commit';
    return { outcome, pack_id: pack.id, status: pack.status, ...scan.notices };
  } catch (error) {
    if (previousIgnore) Object.assign(pack, previousIgnore);
    throw error;
  }
}

export function resumeFromGate(ctx, { packId, action, decision, instance }) {
  const { stateDir, config, manifest, state } = ctx;
  const pack = state.packs[packId || state.active_pack_id];
  if (!pack) throw new Error('No active pack found');
  if (pack.status !== 'PAUSED_FOR_HUMAN') {
    throw new Error(`Pack ${pack.id} is not paused (current status: ${pack.status})`);
  }

  const prevGate = pack.gate;
  const packDef = getPackDef(manifest, pack.id);
  const act = String(action ?? 'approve').toLowerCase();
  const gateReason = prevGate?.reason || 'UNKNOWN';
  if (gateReason === 'AMBIGUITY' && act !== 'abort') {
    if (act !== 'approve' || typeof decision !== 'string' || !decision.trim()) {
      throw new Error('请用 approve 和非空的 --decision 记录人的回答，或用 abort 终止。');
    }
    const [pending] = pendingQuestions(state, pack, questionGroups(manifest).get(pack.id));
    if (prevGate.question_scope && pending?.question_scope.key !== prevGate.question_scope.key) {
      throw new Error('问题或适用范围已变，请运行 grow-loop next 查看当前问题。');
    }
  }
  if (gateReason === ALLOWED_GATE_REASONS.CHOICE_NEEDED && act !== 'abort') return answerChoice(ctx, pack, act, decision);
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const at = new Date().toISOString();
  const questions = prevGate?.questions?.length ? { questions: redactor.redactValue(prevGate.questions) } : {};
  let approvedPosition = null;
  if (gateReason === ALLOWED_GATE_REASONS.OUT_OF_SCOPE_CHANGE) {
    if (!prevGate.allowed_resume_actions.includes(act)) {
      throw outOfScopeGateError(ctx, pack, `请为 OUT_OF_SCOPE_CHANGE 选择 --action ${prevGate.allowed_resume_actions.join('、')} 中的一项。`);
    }
    if (act !== 'abort') return resumeOutOfScopeChange(ctx, pack, packDef, act, decision);
  } else if (['expand', 'revert', 'ignore'].includes(act)) {
    throw new Error('expand、revert 和 ignore 适用于 OUT_OF_SCOPE_CHANGE 关口。');
  }
  if (gateReason === ALLOWED_GATE_REASONS.EXECUTOR_BLOCKED) {
    if (!prevGate.allowed_resume_actions.includes(act)) {
      const continueAction = prevGate.allowed_resume_actions.includes('continue') ? 'continue, ' : '';
      throw new Error(`Use --action ${continueAction}retry, approve, switch_instance or abort for an EXECUTOR_BLOCKED gate.`);
    }
    if (act === 'continue' && (typeof decision !== 'string' || !decision.trim())) {
      throw new Error('接着写需要填写非空的 --decision 原话。');
    }
    if (act === 'switch_instance' && (instance === pack.active_instance || !Object.hasOwn(config?.executors ?? {}, instance))) {
      throw new Error('Choose a different configured executor with --instance.');
    }
  } else if (act === 'continue') {
    throw new Error('Use --action continue for an EXECUTOR_BLOCKED gate.');
  }
  const retryReview = prevGate?.resume_status === 'REVIEW'
    && [ALLOWED_GATE_REASONS.INFRA_BLOCKED, ALLOWED_GATE_REASONS.REVIEWER_INVALID].includes(gateReason);
  if (prevGate?.infra_error === EXECUTABLE_NOT_FOUND) {
    if (!prevGate.allowed_resume_actions.includes(act)) {
      throw new Error('Use --action retry, switch_instance or abort for an INFRA_BLOCKED gate.');
    }
    const failedInstance = retryReview ? pack.review_instance : pack.active_instance;
    if (act === 'switch_instance' && (instance === failedInstance || !Object.hasOwn(config?.executors ?? {}, instance))) {
      throw new Error('Choose a different configured executor with --instance.');
    }
  }
  if (gateReason === ALLOWED_GATE_REASONS.REVIEWER_INVALID && !prevGate.allowed_resume_actions.includes(act)) {
    throw new Error('审查员对不上时只能选：改好配置后重新检查（retry）、换审查员（switch_instance）或终止（abort）。');
  }
  if (gateReason === ALLOWED_GATE_REASONS.EXTERNAL_COMMIT) {
    if (!prevGate.allowed_resume_actions.includes(act)) {
      throw new Error('Use --action approve or abort for an EXTERNAL_COMMIT gate.');
    }
    if (act === 'approve') {
      if (typeof decision !== 'string' || !decision.trim()) {
        throw new Error('Specify a non-empty --decision to approve the external commits.');
      }
      approvedPosition = readGitPosition(state.repo_dir);
      if (!approvedPosition) throw new Error('Git HEAD is unavailable. Restore access to Git before approving the external commits.');
    }
  }

  if (act === 'commit' && (typeof decision !== 'string' || !decision.trim())) {
    throw new Error('允许提交需要填写非空的 --decision 原话，它会写进提交记录。');
  }

  if (!['abort', 'approve', 'retry', 'repair', 'commit', 'switch_instance', 'continue', 'recheck'].includes(act)
    || !Array.isArray(prevGate?.allowed_resume_actions) || !prevGate.allowed_resume_actions.includes(act)) {
    throw new Error(`${gateReason} 不支持该动作。请使用 grow-loop next 查看允许的 --action。`);
  }
  if (act === 'approve' && ['EXTERNAL_EFFECT', 'RELEASE'].includes(gateReason)) {
    if (typeof decision !== 'string' || !decision.trim()) throw new Error('授权外部操作需要非空的 --decision 原话。');
    if (gateReason === 'EXTERNAL_EFFECT' && !isDeepStrictEqual(new Set(prevGate.questions), new Set(pendingEffects(pack, packDef)))) {
      throw new Error('外部操作范围已变化，请重新核对当前授权。');
    }
  }
  if (act === 'switch_instance' && (!instance || !Object.hasOwn(config?.executors ?? {}, instance))) {
    throw new Error(`Unknown executor instance "${instance}" in config.executors`);
  }
  recordGateResume(ctx, pack, act, decision, instance);
  if (['continue', 'repair', 'retry', 'commit', 'switch_instance', 'recheck'].includes(act) && typeof decision === 'string' && decision.trim()) {
    (pack.decisions ??= []).push({
      gate_reason: gateReason,
      action: act,
      decision: redactor.redactString(decision),
      at,
      ...questions
    });
  }

  if (act === 'abort') {
    state.loop_status = 'ABORTED';
    pack.gate = null;
    saveState(stateDir, state);
    return { outcome: 'aborted', pack_id: pack.id };
  }

  if (act === 'recheck') {
    pack.gate = null;
    pack[`${tierKey(pack.current_tier)}_review_limit`] = getTierReviews(pack) + 1;
    return requestEvidence(ctx, pack, getBudgets(config));
  }

  if (act === 'commit') {
    pack.gate = null;
    // The human ships it as it is, so open trade-offs are not asked any more.
    delete pack.pending_choices;
    pack.status = 'READY_TO_COMMIT';
    pack.passed_by = {
      kind: 'human', gate_reason: gateReason, decision: redactor.redactString(decision || ''),
      implement_run_id: pack.last_run_id ?? null
    };
    saveState(stateDir, state);
    return { outcome: 'ready_to_commit', pack_id: pack.id };
  }

  if (retryReview && (act === 'retry' || act === 'switch_instance')) {
    delete pack.review_session;
    if (act === 'switch_instance') pack.review_instance = instance;
    else if (gateReason === ALLOWED_GATE_REASONS.REVIEWER_INVALID) delete pack.review_instance;
    if (act === 'retry' && gateReason === ALLOWED_GATE_REASONS.REVIEWER_INVALID && !pack.evidence_note && getBudgets(config).reviewMode === 'none') {
      // Review was switched off in the config: the package goes to commit, recorded as not reviewed.
      pack.gate = null;
      pack.status = 'READY_TO_COMMIT';
      pack.passed_by = { kind: 'no_review', implement_run_id: pack.last_run_id ?? null };
      saveState(stateDir, state);
      return { outcome: 'ready_to_commit', pack_id: pack.id, review_skipped: true };
    }
    pack.gate = null;
    pack.status = 'REVIEW';
    saveState(stateDir, state);
    return {
      outcome: act === 'retry' ? 'resumed_review' : 'switched_instance',
      pack_id: pack.id,
      reviewer_instance: redactor.redactString(pack.review_instance)
    };
  }

  if (act === 'switch_instance') {
    pack.active_instance = instance;
    invalidateSession(pack);
    pack.gate = null;
    pack.status = 'IMPLEMENT';
    saveState(stateDir, state);
    return { outcome: 'switched_instance', pack_id: pack.id, active_instance: instance };
  }

  if (act === 'continue' || act === 'repair' || act === 'retry') {
    pack.gate = null;
    if (act === 'retry') invalidateSession(pack);
    if (act === 'continue') {
      const previousScope = new Set([...(prevGate.scope_files ?? []), ...(prevGate.co_change_files ?? [])]);
      const currentScope = new Set([packDef?.scope_files, packDef?.co_change_files]
        .flatMap((files) => Array.isArray(files) ? files : []));
      pack.continue_pending = {
        blocked_reason: prevGate.summary,
        decision: pack.decisions.at(-1).decision,
        at,
        added_scope: [...currentScope].filter((file) => !previousScope.has(file))
      };
    }
    if (act === 'repair') grantRepairRound(pack, getBudgets(config));
    pack.status = 'IMPLEMENT';
    saveState(stateDir, state);
    // Trade-offs raised by the review that stopped here are asked before the repair is built.
    const asked = askChoice(ctx, pack, 'IMPLEMENT');
    if (asked) return { ...asked, pack_id: pack.id };
    return { outcome: 'resumed_implement', pack_id: pack.id, active_instance: pack.active_instance };
  }

  // Only an allowed approval can reach this branch.
  pack.resolved_gates = pack.resolved_gates || {};
  if (gateReason === 'AMBIGUITY' && prevGate.question_scope?.pack_ids.length > 1) {
    (pack.decisions ??= []).push({
      gate_reason: gateReason, action: act, decision: redactor.redactString(decision), at,
      question_scope: prevGate.question_scope, ...questions
    });
    // Another --pack may already have paused on this very question.
    for (const id of prevGate.question_scope.pack_ids) {
      const other = state.packs[id];
      if (other === pack || other?.gate?.question_scope?.key !== prevGate.question_scope.key) continue;
      other.status = other.gate.resume_status ?? 'PENDING';
      other.gate = null;
      refreshQuestions(state, other, manifest);
    }
  } else if (prevGate?.reason) {
    // Previous approvals stay in the event log. Render only the currently
    // authorized operations, keeping each answer attached to its own subset.
    const previous = pack.resolved_gates[gateReason];
    if (gateReason === 'EXTERNAL_EFFECT' && previous?.questions?.length) {
      (pack.decisions ??= []).push({ ...previous, gate_reason: gateReason, action: act, at: previous.approved_at });
    }
    pack.resolved_gates[prevGate.reason] = {
      approved_at: at,
      ...(gateReason === 'EXTERNAL_EFFECT' && {
        effect_keys: approvedEffectKeys(packDef),
        question_keys: approvedEffectKeys({ external_effects: prevGate.questions })
      }),
      ...(prevGate.question_scope && { question_scope: prevGate.question_scope }),
      decision: redactor.redactString(decision || ''),
      ...(approvedPosition && { base_commit: approvedPosition.head, base_branch: approvedPosition.branch }),
      ...questions
    };
  }
  pack.gate = null;

  if (gateReason === ALLOWED_GATE_REASONS.EXECUTOR_BLOCKED) {
    const scan = scanOutOfScopeChanges(ctx, pack, packDef);
    if (scan.files?.length || (scan.files === null && scan.git_expected)) return outOfScopeOutcome(ctx, pack, 'VERIFY', scan);
    pack.status = 'VERIFY';
    saveState(stateDir, state);
    return { outcome: 'approved', pack_id: pack.id, status: pack.status, ...scan.notices };
  }

  if (approvedPosition) {
    pack.base_commit = approvedPosition.head;
    pack.base_branch = approvedPosition.branch;
    pack.status = prevGate.resume_status;
    pack.gate = prevGate.prior_gate ?? null;
    saveState(stateDir, state);
    return {
      outcome: 'approved', pack_id: pack.id, status: pack.status, base_commit: pack.base_commit,
      ...(pack.status === 'PAUSED_FOR_HUMAN' && { question: buildQuestion(ctx, pack) })
    };
  }

  // If resuming a preflight gate, re-check any remaining preflight gates (AMBIGUITY / EXTERNAL_EFFECT)
  if (['AMBIGUITY', 'EXTERNAL_EFFECT'].includes(gateReason) && prevGate.resume_status) {
    pack.status = prevGate.resume_status;
    refreshQuestions(state, pack, manifest);
    saveState(stateDir, state);
    return { outcome: pack.gate ? 'paused_next_gate' : 'approved', pack_id: pack.id, status: pack.status,
      ...(pack.gate && { question: buildQuestion(ctx, pack) }) };
  }
  if (PREFLIGHT_GATE_REASONS.has(prevGate?.reason) && packDef) {
    pack.status = 'PENDING';
    saveState(stateDir, state);
    const nextDirective = startOrAdvanceActivePack(ctx, pack.id);
    return {
      outcome: nextDirective.action === 'PAUSE_FOR_HUMAN' ? 'paused_next_gate' : 'approved',
      pack_id: pack.id,
      tier: pack.current_tier,
      active_instance: pack.active_instance,
      next: nextDirective,
      ...(nextDirective.question && { question: nextDirective.question })
    };
  }

  pack.status = 'IMPLEMENT';
  saveState(stateDir, state);
  return { outcome: 'approved', pack_id: pack.id, tier: pack.current_tier, active_instance: pack.active_instance };
}
