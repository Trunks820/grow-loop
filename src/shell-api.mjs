import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { packNeeds } from './handoff.mjs';
import { summarizeLessons } from './lesson-cards.mjs';
import { buildRedactor } from './redact.mjs';
import { EXECUTABLE_NOT_FOUND, infraErrorLabel, TOOL_SILENT_EXIT } from './adapters/base.mjs';
import { getBudgets, getPackDef, getTierReviews, resumeFromGate, reviewerProblem, runPackCommand, TIER_LABELS, tierKey } from './router.mjs';
import { parseBlockedParts } from './task-builder.mjs';
import { checkDependencies, explainBlock, selectActivePack } from './schedule.mjs';
import { readEvents, readJsonSafe, readManifest, syncManifestIntoState, writeManifestWithReason } from './state.mjs';

export const NEXT_COMMANDS = Object.freeze({
  next: 'grow-loop next',
  dispatch: 'grow-loop dispatch',
  dryRun: 'grow-loop dispatch --dry-run',
  verify: 'grow-loop verify',
  evidence: 'grow-loop record evidence --note-file <证据.md>',
  review: 'grow-loop dispatch --stage review',
  report: 'grow-loop record review --report <report.md>',
  commit: 'grow-loop record commit --from-git',
  manifestAck: 'grow-loop manifest-ack --reason "<原因>"'
});

// Each option is [label, text hint, what happens after choosing it]; a missing entry uses ACTIONS.
const GATE_COPY = {
  AMBIGUITY: {
    title: '开工前需要你回答几个问题',
    approve: ['按我的回答开工', '请填写每个问题的回答。', '记下你的回答写进任务书，然后开工。'],
    recommend: ['approve', '逐条回答后开工。']
  },
  EXTERNAL_EFFECT: {
    title: '需要你确认会影响外部的操作',
    approve: ['授权列出的操作并继续开工', '请填写授权原话。', '记下授权，然后开工。'],
    recommend: [null, '仅复用你已明确授权本次操作、目标和环境的原话。涉及敏感写入或部署且未获明确授权时，必须先询问你。']
  },
  BLAST_RADIUS_SPLIT: {
    title: '这个包改动较多，需要你决定怎么做',
    approve: ['允许二档直接执行这个包', null, '这个包直接交给二档执行。'],
    abort: [null, null, '整个流程停下；把这个包拆小后重新导入。'],
    recommend: ['approve', '拆包要终止整个流程重来，代价更大；包里确实是一件事就直接放行。']
  },
  BUDGET_EXCEEDED: {
    title: '本包可用的修复机会已用完',
    recommend: ['repair', '先看上面最后一次没过的原话；你认同这个问题就再修一轮。']
  },
  REVIEW_CAP_REACHED: {
    title: '审查次数到上限，还有问题没过',
    commit: [null, null, '带着这些问题去本地提交；提交记录写明是你拍板放行的，附上你的原话。'],
    recommend: ['repair', '你认同这些问题就再修一轮；你认为是审错了，就选允许提交，并在原话里写明理由。']
  },
  evidenceCap: {
    title: '仅缺验收证据，审查次数已用完',
    recheck: ['补证后再独立复核一次', null, '总控补证后仅追加一次只读复核，不扣开发修复次数。'],
    recommend: ['recheck', '已有可核验的实跑记录或能安全补齐时再追加。此选择不授权写入或部署。']
  },
  INFRA_BLOCKED: {
    title: '执行工具遇到环境问题',
    retry: [null, null, '排除环境问题后，用同一个执行工具从头再跑一次，不扣修复次数。'],
    recommend: ['retry', '先按工具原话排除环境问题（比如补权限、重新登录、换网络），再重试。']
  },
  EXECUTOR_BLOCKED: {
    title: '执行者报告没做完',
    continue: ['已扩范围或补好条件，让执行者接着写（不扣修复次数）', '请填写同意扩范围或确认条件已补齐的原话。', '执行者接着上次的进度写，不扣修复次数。'],
    retry: ['用当前实例从头重新执行', null, '同一个执行工具从头重新执行，不扣修复次数。'],
    approve: ['代码已写完，接受现有改动进入验证', null, '不再派执行者，直接拿现在的改动去测试。'],
    recommend: ['continue', '先照「需要你做什么」处理好，再让执行者接着写。']
  },
  EXTERNAL_COMMIT: {
    title: '外部提交改到了需要保护的文件',
    approve: ['接受这些外部提交并从原阶段继续', '请填写核对结果和放行理由。', '以当前 Git HEAD 为新基线，从原来的阶段接着做。'],
    recommend: ['approve', '核对这些提交是你有意做的，再放行。']
  },
  OUT_OF_SCOPE_CHANGE: {
    title: '发现本包范围外的改动',
    expand: ['把这些文件加进本包范围，继续', '请填写同意扩大范围的原话。', '这些文件加进本包范围，从暂停前的阶段继续。'],
    revert: ['我已撤掉这些改动，继续', null, 'loop 复查确实撤掉了，再从暂停前的阶段继续。'],
    ignore: ['这些不是本包改的，放行', '请填写确认这些改动不属于本包的原话。', '记下这些改动不属于本包，放行后继续。'],
    recommend: [null, '本包确实需要改这些文件就扩范围；是误改就撤掉后选「我已撤掉」；是你自己在别处改的就放行。']
  },
  REVIEWER_INVALID: {
    title: '审查员对不上，派不了审查',
    retry: ['改好配置后重新检查', null, '重新读配置，审查员对得上就派审查，不占审查次数。'],
    recommend: ['retry', '照上面说的改配置后重新检查；或者换一个对得上的审查员。']
  },
  RELEASE: {
    title: '发布相关操作需要你批准',
    approve: ['记录发布批准并继续任务', '请填写授权原话。', '记下你的批准，继续任务。'],
    recommend: [null, '推送、合并或部署须有你明确批准该操作和目标的原话，不能从测试要求推断。']
  }
};

const ACTIONS = {
  approve: ['确认并继续执行', null, '记下你的决定，继续往下做。'],
  abort: ['先不做，终止整个流程', null, '整个流程停下，这个包和后面的包都不再往下做。'],
  repair: ['再修一轮（修、测、审各一次）', null, '当前档再修一次，修完自动测试，测过了自动送审；审查只看还没解决的问题和这次改动新带进来的问题。'],
  retry: ['用当前实例重新执行', null, '同一个执行工具从头再跑一次，不扣修复次数。'],
  commit: ['允许进入本地提交阶段', '请填写为什么放行，这句原话会写进提交记录。', '不再修，拿现在的改动去本地提交；提交记录写明是你拍板放行的，附上你的原话。']
};

const HANDOFF_FIELDS = {
  goal: '这个包要做成什么（goal，一句话）',
  scope_files: '允许改动的文件列表（scope_files，至少填一项）',
  acceptance_criteria: '验收标准（acceptance_criteria，至少一条人能看到结果的检查）',
  risk: '风险等级（risk，填写 low、medium 或 high）',
  tags: '功能标签（tags，至少填一项）'
};

function fingerprint(input) {
  const canonical = JSON.stringify(input, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function option(id, label, textHint = null) {
  return { id, label, needs_text: textHint !== null, text_hint: textHint };
}

function question(ctx, kind, identity, title, body, options) {
  const id = `q-${fingerprint([ctx.stateDir, kind, identity])}`;
  return {
    id, kind, title, body, options,
    answer_command: options.length ? `grow-loop answer --question ${id} --option <选项ID> [--text="<原话>"]` : null
  };
}

function bullets(items) {
  return items.map((item) => `- ${item}`).join('\n');
}

function manifestQuestion(ctx) {
  const { changes } = ctx.manifestChange;
  const state = [];
  if (changes.added_packs.length) state.push(`新增的包：${changes.added_packs.join('、')}`);
  if (changes.removed_packs.length) state.push(`移除的包：${changes.removed_packs.join('、')}`);
  if (changes.order_changed) state.push(`包顺序：${changes.old_order.join('、')} → ${changes.new_order.join('、')}`);
  for (const { id, fields } of changes.changed_packs) {
    state.push(`${id} 改动的字段：${fields.map(({ field }) => field).join('、')}`);
  }
  if (changes.manifest_fields.length) state.push(`清单改动的字段：${changes.manifest_fields.map(({ field }) => field).join('、')}`);
  const body = [stopBody(null, { why: '工作区的 manifest.json 被手动改过，loop 要你确认后才按新清单继续。', state },
    ['怎么选：', '- 「确认这些改动」：按新清单继续，并记下你填写的原因。'],
    '「确认这些改动」。改动不是你做的，就先把 manifest.json 改回去。')];
  const snapshotPath = ctx.paths.manifestSnapshotPath;
  const identity = [
    statSync(snapshotPath, { throwIfNoEntry: false })?.mtimeMs,
    readManifest(snapshotPath), ctx.manifest ?? readManifest(ctx.paths.manifestPath), changes
  ];
  return question(ctx, 'MANIFEST_CHANGED', identity, '确认手动改过的清单', body.join('\n'), [
    option('confirm', '确认这些改动', '请填写为什么改这份清单。')
  ]);
}

function switchOptionId(instance) {
  return `switch_instance:${fingerprint(instance)}`;
}

function gitStatusLabel(status) {
  if (status === '??') return '新增（未跟踪）';
  if (status.includes('U')) return '冲突';
  if (status.includes('D')) return '删除';
  if (status.includes('A')) return '新增';
  if (status.includes('M')) return '修改';
  return status;
}

const repairCounts = (pack) => `一档已修复 ${pack.tier1_repairs ?? 0} 次，二档已修复 ${pack.tier2_repairs ?? 0} 次。`;

// Whether the version a human may release has been tested and reviewed.
function versionLine(source) {
  if (source === 'VERIFY') return '当前这一版测试没过，也还没审过。';
  if (source.startsWith('REVIEW')) return '当前这一版测试过了，审查没过。';
  return '当前这一版开发没做完，没测也没审。';
}

function findingLines(findings) {
  return (findings ?? []).map(({ severity, title, summary, locator }) =>
    `[${severity ?? '无级别'}] ${title || summary || '没写标题'}${locator ? `（${locator}）` : ''}`);
}

// The last failure in the human's own terms: the failing command and its first error lines, or the review findings.
function lastFailureLines(pack, gate) {
  const source = gate.last_failure?.source ?? '';
  if (source === 'VERIFY' && pack.last_verify && !pack.last_verify.passed) {
    const failure = pack.last_verify.failure;
    // A failure recorded by hand carries only its command and the words written for it.
    if (!failure) return [`最后一次没过的是测试：${pack.last_verify.command ?? '没写命令'}，${pack.last_verify.summary || '没写原因'}`];
    const errors = failure?.assertion_lines?.length ? failure.assertion_lines
      : String(failure?.excerpt ?? '').split('\n').map((line) => line.trim()).filter(Boolean).slice(-3);
    return [`最后一次没过的是测试：${failure?.command ?? pack.last_verify.command ?? '配置的测试命令'}，退出码 ${failure?.exit_code ?? '无'}`,
      ...errors.slice(0, 3).map((line) => `  ${line}`)];
  }
  if (source.startsWith('REVIEW') && pack.pending_blocking_findings?.length) {
    return ['最后一次没过的是审查，挡住的问题：', ...findingLines(pack.pending_blocking_findings).map((line) => `  - ${line}`)];
  }
  const summary = gate.last_failure?.summary ?? gate.summary;
  return [`最后一次没过：${summary}`];
}

function gateFacts(ctx, pack) {
  const { gate } = pack;
  switch (gate.reason) {
    case 'AMBIGUITY':
      if (gate.question_scope?.ids.length) {
        return { why: '需要你决定以下需求。', state: [
          `本次回答适用于工作包 ${gate.question_scope.pack_ids.join('、')}，不授权外部操作。`,
          bullets(gate.questions.map((text, i) => `${gate.question_scope.ids[i]}：${text}`))
        ] };
      }
      return { why: '清单里这个包还有没回答的需求问题，按规矩开工前要先定下来。', state: ['要回答的问题：', bullets(gate.questions ?? [])] };
    case 'EXTERNAL_EFFECT':
      return { why: '这个包声明了会影响工作区以外的操作，按规矩要你授权。', state: ['要授权的操作：', bullets(gate.questions ?? [])] };
    case 'BLAST_RADIUS_SPLIT': {
      const files = pack.blast_radius?.estimated_files ?? '未知';
      const limit = getBudgets(ctx.config).blastRadius.pauseSplitFiles;
      return { why: `预计改动 ${files} 个文件，到了 ${limit} 个的上限；改动太大容易反复返工。`, state: [`预计改动 ${files} 个文件。`] };
    }
    case 'BUDGET_EXCEEDED':
      return {
        why: `${TIER_LABELS[tierKey(pack.current_tier)]}的修复机会用完了，最后一次还是没过。`,
        state: [repairCounts(pack), versionLine(gate.last_failure?.source ?? ''), ...lastFailureLines(pack, gate)]
      };
    case 'REVIEW_CAP_REACHED': {
      if (gate.allowed_resume_actions?.includes('recheck')) {
        return { why: gate.summary, state: pack.evidence_pending.map(c => c.id + '：' + (c.note || c.evidence || '缺证')) };
      }
      // A gate from 0.2.5 could pause after a verified repair that nobody reviewed.
      const tier = gate.tier ?? pack.current_tier;
      const reviewed = Boolean(gate.tier);
      const findings = findingLines(pack.pending_blocking_findings);
      return {
        why: reviewed ? `${TIER_LABELS[tierKey(tier)]}的 ${getTierReviews(pack, tier)} 次审查都没过。` : '审查次数到了上限，最后一版测试过了但还没审。',
        state: [
          `一档审了 ${getTierReviews(pack, 'tier1')} 次，二档审了 ${getTierReviews(pack, 'tier2')} 次。`,
          reviewed ? '最后一版已审过。' : '最后一版还没审过。',
          ...(findings.length ? [`挡住的问题（${findings.length} 条）：`, bullets(findings)] : [])
        ]
      };
    }
    case 'INFRA_BLOCKED': {
      const missing = gate.infra_error === EXECUTABLE_NOT_FOUND;
      return {
        why: missing ? gate.summary : `执行工具「${gate.instance ?? pack.active_instance}」遇到环境问题（${infraErrorLabel(gate.error_class)}），这不是代码的问题，所以没扣修复次数。`,
        state: [repairCounts(pack), ...(missing ? [] : gate.error_class === TOOL_SILENT_EXIT
          ? [`${gate.tool_said}。`] : [`工具原话：${gate.tool_said ?? gate.summary}`])]
      };
    }
    case 'EXECUTOR_BLOCKED': {
      // A gate from an older version keeps only the summary, so read the two lines from it.
      const parts = gate.stuck_at || gate.human_action ? gate : parseBlockedParts(gate.summary);
      const state = [`卡在哪：${parts.stuck_at ?? '执行者没写'}`,
        parts.human_action ? `需要你做什么：${parts.human_action}` : '执行者没写「需要人做什么」，请按下面的原话判断。',
        '执行者的原话：', gate.summary];
      if (gate.allowed_resume_actions?.includes('continue')) {
        state.push('如果执行者因为范围外的文件停下，你同意改这些文件，请先用 grow-loop pack scope 扩范围，再选「接着写」。');
      }
      return { why: '执行者报告没做完，停下来等你。', state };
    }
    case 'EXTERNAL_COMMIT':
      return {
        why: '有 loop 以外的提交改到了本包要保护的文件。',
        state: ['外部提交：', bullets((gate.external_commits ?? []).map(({ sha, files }) => `${sha}（${files.join('、')}）`)),
          '冲突文件：', bullets(gate.conflicting_files ?? [])]
      };
    case 'REVIEWER_INVALID':
      return {
        why: gate.problem ?? gate.summary,
        state: [`要审的是${TIER_LABELS[tierKey(pack.current_tier)]}改完的这一版，测试已经过了。`,
          '审查员要满足三条：不是总控自己，没写过这个包的代码，在配置里登记了模型。',
          '只有一个 AI 时，可以在配置里把 review.mode 设成 none，提交记录会写明没审。']
      };
    case 'OUT_OF_SCOPE_CHANGE': {
      const state = [bullets(gate.out_of_scope_files.map(({ path, status }) => `${path}（${gitStatusLabel(status)}）`))];
      if (gate.worktree_notice) {
        state.push(gate.worktree_notice);
        if (gate.allowed_resume_actions?.includes('ignore')) {
          state.push('这些文件里可能有开工前就改过的，不是本包改的请选「这些不是本包改的，放行」');
        }
      }
      return { why: gate.git_unavailable ? '读不到 Git 工作区状态，没法确认有没有改到本包范围外的文件。' : '发现本包范围外的文件被改了。', state };
    }
    default:
      return { why: '推送、合并或部署会影响仓库以外的地方，要你批准。', state: [gate.summary ?? '无'] };
  }
}

// Every stop reads the same way: why it stopped, where things stand, and what each choice does.
function stopBody(packId, { why, state }, choices, recommendation) {
  return [
    ...(packId ? [`工作包 ${packId}。`] : []),
    `为什么停：${why}`,
    '现在什么情况：', ...state.filter((line) => line !== ''),
    ...choices
  ].concat(recommendation ? [`建议：${recommendation}`] : []).join('\n');
}

function gateQuestion(ctx, pack) {
  const { gate } = pack;
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  const copy = gate.reason === 'BLAST_RADIUS_SPLIT' && pack.initial_tier === 'tier1'
    ? { ...GATE_COPY.BLAST_RADIUS_SPLIT, approve: ['允许一档直接执行这个包', null, '这个包直接交给一档执行。'] }
    : gate.allowed_resume_actions?.includes('recheck') && gate.reason === 'REVIEW_CAP_REACHED'
      ? GATE_COPY.evidenceCap : GATE_COPY[gate.reason];
  const effects = [];
  const options = (gate.allowed_resume_actions ?? []).flatMap((action) => {
    if (action === 'switch_instance') {
      const currentInstance = gate.resume_status === 'REVIEW' && ['INFRA_BLOCKED', 'REVIEWER_INVALID'].includes(gate.reason)
        ? pack.review_instance : pack.active_instance;
      // Offer only reviewers that would pass the check.
      const switches = Object.keys(ctx.config?.executors ?? {}).filter((id) => id !== currentInstance)
        .filter((id) => gate.reason !== 'REVIEWER_INVALID' || !reviewerProblem(ctx, pack, id))
        .map((id) => option(switchOptionId(id), `改用 ${redactor.redactString(id)} 并重新执行`));
      if (switches.length) {
        effects.push(gate.resume_status === 'REVIEW' ? '- 「改用 … 并重新执行」：换成选中的审查员来审，不占审查次数。'
          : '- 「改用 … 并重新执行」：换成选中的执行工具从头执行，不扣修复次数。');
      }
      return switches;
    }
    const entry = copy[action] ?? [];
    const [label, hint, effect] = [0, 1, 2].map((index) => entry[index] ?? ACTIONS[action]?.[index] ?? null);
    if (!label) return [];
    effects.push(`- 「${label}」：${effect}`);
    return [option(action, label, hint)];
  });
  const [recommended, reason] = copy.recommend ?? [];
  const recommendedOption = options.find(({ id }) => id === recommended)
    ?? (recommended === 'continue' ? options.find(({ id }) => id === 'retry') : null);
  const recommendation = recommendedOption ? `「${recommendedOption.label}」。${reason}` : reason;
  const body = stopBody(pack.id, gateFacts(ctx, pack), ['怎么选：', ...effects], recommendation);
  const choices = options.map(({ id, needs_text }) => [id, needs_text]);
  const result = question(ctx, gate.reason, [pack.id, gate, choices], copy.title, redactor.redactString(body), options);
  return { ...result, recommended: recommendedOption?.id ?? null };
}

// A trade-off the reviewer left to the human: the reviewer's options, the current way, and room for another.
function choiceQuestion(ctx, pack) {
  const { gate } = pack;
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  const choices = pack.pending_choices ?? [];
  const choice = choices[gate.choice_index];
  if (!choice) return null;
  const afterPass = gate.resume_status === 'READY_TO_COMMIT';
  const current = choice.options.find(({ id }) => id === choice.current);
  const effects = choice.options.map(({ id, label }) => id === choice.current
    ? `- 「${label}」：现在就是这样${afterPass ? '，选它不用再改' : ''}。`
    : `- 「${label}」：执行者照这个改一版，再审。`);
  effects.push('- 「另一种」：写你想要的做法，执行者照你的话改一版，再审。');
  effects.push(afterPass ? '这一版不算修复次数，这一档多给一次审查。' : '这次审查还有挡住的问题，这一版跟要修的问题一起改，修复次数照常算。');
  const state = [
    choice.detail,
    ...(current ? [`现在的做法是「${current.label}」。`] : []),
    ...(choices.length > 1 ? [`这次审查一共有 ${choices.length} 条要你定，这是第 ${gate.choice_index + 1} 条。`] : [])
  ];
  const recommended = choice.options.find(({ id }) => id === choice.recommended);
  const body = stopBody(pack.id, { why: '审查员认为这是做法上的取舍，不是代码写错了，要你拿主意。', state },
    ['怎么选：', ...effects], recommended ? `「${recommended.label}」（审查员建议）。` : null);
  const options = [...choice.options.map(({ id, label }) => option(id, label)), option('other', '另一种（写你的话）', '请写你想要的做法。')];
  const result = question(ctx, gate.reason, [pack.id, gate, choice.title], `要你定：${choice.title}`, redactor.redactString(body), options);
  return { ...result, recommended: recommended?.id ?? null };
}

export function buildQuestion(ctx, pack) {
  if (ctx.manifestChange) return manifestQuestion(ctx);
  if (!pack || ['ABORTED', 'COMPLETED'].includes(ctx.state.loop_status)) return null;
  if (pack.status === 'PAUSED_FOR_HUMAN' && pack.gate?.reason === 'CHOICE_NEEDED') return choiceQuestion(ctx, pack);
  if (pack.status === 'PAUSED_FOR_HUMAN' && pack.gate && Object.hasOwn(GATE_COPY, pack.gate.reason)) {
    return gateQuestion(ctx, pack);
  }
  const packDef = getPackDef(ctx.manifest, pack.id);
  if (pack.status !== 'PENDING' || !packDef) return null;
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  const packId = redactor.redactString(pack.id);
  if (!checkDependencies(ctx.state, packDef).satisfied) return blockedQuestion(ctx, pack, redactor);
  const needs = packNeeds(packDef, ctx.state.repo_dir);
  if (!needs.length) return null;
  return question(ctx, 'NEEDS_FILL', [pack.id, packDef, needs], '开工前请补齐清单字段', stopBody(packId,
    { why: '这个包缺开工必需的清单字段。', state: ['缺这些字段：', bullets(needs.map((field) => HANDOFF_FIELDS[field]))] },
    ['下一步：', `在工作区的 manifest.json 里找到 ${packId}，补齐上面的字段。补完后确认清单改动，再运行 grow-loop next。`]), []);
}

function blockedQuestion(ctx, pack, redactor) {
  const { stuck, blocked } = explainBlock(ctx.state, ctx.manifest, pack.id);
  const ids = (list) => list.map(redactor.redactString).join('、');
  const lines = blocked.map(({ id, waiting_on: waitingOn, unknown, removed, cycle }) => {
    const reasons = [
      ...(cycle ? [`和别的包互相等：${cycle.map(redactor.redactString).join(' → ')}`] : []),
      ...(waitingOn.length ? [`等 ${ids(waitingOn)} 登记提交`] : []),
      ...(unknown.length ? [`依赖的 ${ids(unknown)} 不存在`] : []),
      ...(removed.length ? [`依赖的 ${ids(removed)} 已从清单移除，还没完成`] : [])
    ];
    return `${redactor.redactString(id)}：${reasons.join('；')}`;
  });
  if (!stuck) {
    return question(ctx, 'BLOCKED_DEPENDENCY', [pack.id, stuck, blocked], '请先处理还没完成的前置包', stopBody(null,
      { why: `${redactor.redactString(pack.id)} 要等前置包做完才能开工。`, state: [bullets(lines)] },
      ['下一步：', '运行 grow-loop next，先做能开工的包。']), []);
  }
  return question(ctx, 'BLOCKED_DEPENDENCY', [pack.id, stuck, blocked], '没有能开工的包', stopBody(null,
    { why: '剩下的包都在等前置包，现在没有能开工的包。', state: [bullets(lines)] },
    ['下一步：', '在清单里改这些包的依赖（depends_on）并确认清单改动；前置包已在 loop 外做完的，用 grow-loop record external 登记。之后再运行 grow-loop next。']), []);
}

export function dispatchStillRunning(run) {
  if (!run?.pid || run.kind === 'self') return false;
  try {
    process.kill(run.pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// A CLI exit is not a recorded transition. Match the latest start by run ID,
// ignoring late finishes of superseded runs and unrelated ledger activity.
export function dispatchReceipt(pack, events) {
  if (!pack || pack.inflight_run?.kind === 'self') return null;
  const run = pack.inflight_run;
  const index = events.findLastIndex(e => e.pack_id === pack.id && e.type === 'dispatch_started');
  const start = run && run.run_id !== events[index]?.run_id ? null : events[index];
  if (!run && (!start?.run_id || start.executor_tool === 'self')) return null;
  const id = run?.run_id ?? start?.run_id;
  let finish, recorded = false;
  for (let i = index + 1; start && i < events.length; i++) {
    const e = events[i];
    if (e.pack_id !== pack.id || (e.run_id && e.run_id !== id)) continue;
    if (e.type === 'dispatch_finished') finish = e;
    if (['implement_completed', 'implement_blocked', 'review_recorded', 'infra_failure',
      'repair_scheduled', 'escalated_to_tier2', 'gate_paused', 'gate_resumed',
      'pack_completed_externally'].includes(e.type)) recorded = true;
  }
  const alive = dispatchStillRunning(run);
  const since = Date.now() - Date.parse(finish?.ts);
  return {
    run_id: id, stage: run?.stage ?? start?.stage, started_at: run?.started_at ?? start?.started_at ?? start?.ts,
    finished_at: finish?.ts ?? null, status: finish?.status ?? null,
    run_ms: Number.isFinite(finish?.elapsed_seconds) ? Math.round(finish.elapsed_seconds * 1000) : null,
    since_finish_ms: since >= 0 ? since : null,
    unconfirmed: run ? !alive : !recorded
  };
}

function currentStop(ctx, pack, question, dispatch) {
  const { loop_status: loopStatus } = ctx.state;
  if (question) {
    const isPackGate = pack?.status === 'PAUSED_FOR_HUMAN' && !ctx.manifestChange;
    return {
      phase: isPackGate ? 'PAUSE_FOR_HUMAN' : question.kind,
      waiting_for: 'human',
      reason: question.kind,
      next_command: question.answer_command ?? (question.kind === 'NEEDS_FILL' ? NEXT_COMMANDS.manifestAck : NEXT_COMMANDS.next)
    };
  }
  if (['COMPLETED', 'ABORTED'].includes(loopStatus)) {
    return { phase: loopStatus, waiting_for: 'none', reason: null, next_command: null };
  }
  if (!pack) {
    return { phase: loopStatus, waiting_for: 'coordinator', reason: null, next_command: NEXT_COMMANDS.next };
  }
  const phase = pack.status === 'READY_TO_COMMIT' ? 'COMMIT' : pack.status;
  const run = pack.inflight_run;
  if (dispatch?.unconfirmed && ['IMPLEMENT', 'VERIFY', 'REVIEW'].includes(phase)) {
    return { phase, waiting_for: 'coordinator', reason: 'DISPATCH_UNCONFIRMED', next_command: null };
  }
  if (run && run.kind !== 'self' && !dispatch?.unconfirmed) {
    return { phase, waiting_for: 'executor', reason: 'DISPATCH_RUNNING', next_command: null };
  }
  if (run?.kind === 'self' && !run.route_changed) {
    const command = run.stage === 'review' ? NEXT_COMMANDS.report : 'grow-loop record implement --passed --note-file <完成说明.md>';
    return { phase, waiting_for: 'coordinator', reason: 'SELF_RUN_PENDING', next_command: command };
  }
  if (phase === 'REVIEW' && pack.evidence_pending) {
    return { phase, waiting_for: 'coordinator', reason: 'EVIDENCE_INCOMPLETE',
      missing: pack.evidence_pending.map(c => c.id), next_command: NEXT_COMMANDS.evidence };
  }
  const commands = {
    IMPLEMENT: pack.prepared_run?.stage === 'implement' ? NEXT_COMMANDS.dispatch : NEXT_COMMANDS.dryRun,
    VERIFY: NEXT_COMMANDS.verify,
    REVIEW: NEXT_COMMANDS.review,
    COMMIT: NEXT_COMMANDS.commit
  };
  const batch = ['IMPLEMENT', 'VERIFY', 'REVIEW'].includes(phase)
    ? runPackCommand(ctx, pack, getPackDef(ctx.manifest, pack.id), { suggestPreview: true }) : null;
  return { phase, waiting_for: 'coordinator', reason: null, next_command: batch ?? commands[phase] ?? NEXT_COMMANDS.next };
}

function coreIdeasStatus(manifest, state) {
  const ideas = manifest.core_ideas;
  if (!ideas?.items?.length) return null;
  const version = ideas.version ?? 1;
  return {
    version,
    confirmed: ideas.confirmed !== false,
    stale_packs: state.pack_order.filter((id) => state.packs[id].status === 'COMMITTED'
      && (state.packs[id].core_ideas_version ?? version) < version)
  };
}

export function buildShellStatus(ctx, { brief = false, events = readEvents(ctx.paths.eventsPath) } = {}) {
  const { state, config, manifest, paths } = ctx;
  const activeId = state.active_pack_id ?? selectActivePack(state, manifest);
  const activePack = state.packs[activeId];
  const question = buildQuestion(ctx, activePack);
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const dispatch = dispatchReceipt(activePack, events);
  const now = { pack_id: redactor.redactString(activeId), ...currentStop(ctx, activePack, question, dispatch) };
  const receipt = dispatch ? { dispatch: redactor.redactValue(dispatch) } : {};
  if (brief && ['NEEDS_FILL', 'BLOCKED_DEPENDENCY'].includes(question?.kind)) {
    now.waiting_for = 'coordinator';
    now.next_command = NEXT_COMMANDS.next;
  }
  if (brief) return {
    schema: 'grow-loop.brief/1', loop_status: state.loop_status, now, ...receipt,
    ...(question && { question: { id: question.id, kind: question.kind, title: question.title } })
  };
  const lessons = summarizeLessons(ctx, events);
  const packDefs = new Map(manifest.packs.map((pack) => [pack.id, pack]));
  const packs = state.pack_order.map((id) => {
    const pack = state.packs[id];
    const run = pack.inflight_run;
    return {
      id: redactor.redactString(pack.id),
      title: redactor.redactString(pack.title ?? pack.id),
      status: pack.status,
      tier: pack.current_tier ?? null,
      instance: redactor.redactString(pack.active_instance ?? null),
      tier1_repairs: pack.tier1_repairs ?? 0,
      tier2_repairs: pack.tier2_repairs ?? 0,
      review_rounds: pack.review_rounds ?? 0,
      tier1_reviews: getTierReviews(pack, 'tier1'),
      tier2_reviews: getTierReviews(pack, 'tier2'),
      passed_by: pack.passed_by ? redactor.redactValue(pack.passed_by) : null,
      needs: pack.status === 'PENDING' ? packNeeds(packDefs.get(id), state.repo_dir) : [],
      inflight_run: run ? { stage: run.stage ?? null, started_at: run.started_at ?? null } : null,
      commit: pack.commit?.sha ?? null,
      completed_externally: pack.completed_externally ?? null,
      gate: pack.gate?.reason ?? null
    };
  });
  return {
    schema: 'grow-loop.status/1',
    loop_status: state.loop_status,
    active_pack_id: redactor.redactString(state.active_pack_id ?? null),
    now, ...receipt,
    packs,
    pending: {
      manifest_change: ctx.manifestChange ?? null,
      // Lessons have no drafts since 0.3.0; the field stays for shells that read it.
      lesson_drafts: 0,
      open_todos: (state.todos ?? []).filter(({ status }) => status === 'open').length,
      in_round_tech_debt: readJsonSafe(paths.techDebtJsonPath, { items: [] }).items.filter(({ status }) => status === 'IN_ROUND').length
    },
    lessons: {
      project_dir: lessons.projectRel,
      active: lessons.active,
      added: lessons.added.length,
      pending_share: lessons.pendingShare.length
    },
    core_ideas: coreIdeasStatus(manifest, state),
    question
  };
}

export function acknowledgeManifest(ctx, reason, details) {
  const changes = writeManifestWithReason(ctx, ctx.manifest, reason, 'manifest_ack', details);
  return changes
    ? { ok: true, message: 'Manifest changes acknowledged.', changes }
    : { ok: true, message: 'No manifest changes.' };
}

export function answerQuestion(ctx, { id, optionId, text }) {
  const { state } = ctx;
  let pack = state.packs[state.active_pack_id];
  let current = buildQuestion(ctx, pack);
  // The commands with --pack can also return a question for a non-active pack.
  if (current?.id !== id && !ctx.manifestChange) {
    pack = state.pack_order.map((packId) => state.packs[packId]).find((candidate) =>
      candidate.status === 'PAUSED_FOR_HUMAN' && buildQuestion(ctx, candidate)?.id === id);
    current = buildQuestion(ctx, pack);
  }
  if (!current || current.id !== id) {
    throw new Error('这个问题已经变化或处理完毕。请重新运行 grow-loop status --format shell。');
  }
  if (!current.options.length) throw new Error(current.body);
  const selected = current.options.find((option) => option.id === optionId);
  if (!selected) throw new Error('这个问题没有该选项。请使用 question.options 里列出的选项。');
  if ((text !== undefined && typeof text !== 'string') || (selected.needs_text && !text?.trim())) {
    throw new Error('这个选项需要填写非空的 --text。');
  }
  if (current.kind === 'MANIFEST_CHANGED') {
    syncManifestIntoState(state, ctx.manifest);
    const active = state.packs[state.active_pack_id];
    if (active) {
      const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
      (active.decisions ??= []).push({
        gate_reason: current.kind, action: optionId, decision: redactor.redactString(text), at: new Date().toISOString()
      });
    }
    return acknowledgeManifest(ctx, text, { question_id: id, answer_text: text });
  }
  const instance = Object.keys(ctx.config?.executors ?? {}).find((id) => switchOptionId(id) === optionId);
  return resumeFromGate(ctx, { packId: pack.id, action: instance ? 'switch_instance' : optionId, decision: text, instance });
}
