import { getStatePaths, readEvents, readJsonSafe, readManifest } from './state.mjs';
import { buildRedactor } from './redact.mjs';
import { checkDependencies, selectActivePack } from './schedule.mjs';
import { buildShellStatus } from './shell-api.mjs';
import { getPackDef, getRepairRounds, getTierReviews, passedByLabel } from './router.mjs';
import { summarizeLessons } from './lesson-cards.mjs';
import { tokenSummary, usageRows } from './token-usage.mjs';
import { checksFor } from './plan-progress.mjs';

function finalChecks(state, manifest, show, brief = false) {
  const results = [];
  for (const def of manifest.packs) {
    const finals = def.acceptance_details?.filter(d => d.final === true) ?? [];
    if (!finals.length) continue;
    const pack = state.packs[def.id];
    const checks = new Map(checksFor(def, def, pack));
    for (const { id } of finals) {
      const result = checks.get(id) ?? 'unverified';
      const reviewed = pack?.status === 'COMMITTED' && pack.passed_by?.kind === 'review';
      results.push({ id: show(def.id) + '/' + show(id), result: result === 'passed' && !reviewed ? 'unverified' : result });
    }
  }
  if (!results.length) return [];
  const open = results.filter(x => x.result !== 'passed');
  const labels = { human: '待人验', stale: '待重验', failed: '未通过', revised: '标准已变', evidence: '待补证', unverified: '未确认' };
  const summary = '业务联验 · 审查通过 ' + (results.length - open.length) + '/' + results.length;
  if (brief) return [summary + (open.length ? ' · 另有 ' + open.length + ' 项待核对' : '')];
  return ['- ' + summary, ...open.map(x => '  - ' + x.id + ' · ' + labels[x.result])];
}

const PHASE_LABELS = {
  PENDING: '没开始',
  IMPLEMENT: '实现中',
  VERIFY: '验证中',
  REVIEW: '审查中',
  COMMIT: '待提交',
  READY_TO_COMMIT: '待提交',
  PAUSED_FOR_HUMAN: '等人',
  PAUSE_FOR_HUMAN: '等人',
  NEEDS_FILL: '等补清单字段',
  BLOCKED_DEPENDENCY: '等前置包',
  MANIFEST_CHANGED: '清单改动待确认',
  COMMITTED: '已提交',
  COMPLETED: '全部完成',
  ABORTED: '已终止',
  IDLE: '空闲'
};

const label = (status) => PHASE_LABELS[status] ?? status;

// A package has been implemented once its work moved past implementation.
const IMPLEMENTED = new Set(['VERIFY', 'REVIEW', 'READY_TO_COMMIT']);

// Keep progress cheap: read only the ledger, never walk the run directories here.
// Timestamps are wall time. A missing measurement is not a zero-duration run.
export function packTimings(events) {
  const stats = new Map();
  const add = (row, key, seconds) => {
    if (Number.isFinite(seconds) && seconds >= 0) row[key] = (row[key] ?? 0) + seconds;
  };
  for (const e of events) {
    if (!e.pack_id) continue;
    if (!stats.has(e.pack_id)) stats.set(e.pack_id, { fresh: 0, resume: 0 });
    const row = stats.get(e.pack_id);
    switch (e.type) {
      case 'dispatch_started':
        if (Number.isFinite(e.preparation_ms)) add(row, 'prepare', e.preparation_ms / 1000);
        if (e.executor_tool && e.executor_tool !== 'self') row[e.resumed_session ? 'resume' : 'fresh']++;
        break;
      case 'dispatch_finished':
      case 'self_run_recorded':
        add(row, e.stage, e.elapsed_seconds);
        break;
      case 'verify_recorded':
        for (const [i, seconds] of (e.attempt_seconds ?? []).entries()) {
          add(row, 'verify', seconds);
          if (i > 0) add(row, 'retry', seconds);
        }
        break;
      case 'gate_paused':
        row.pausedAt ??= Date.parse(e.ts);
        break;
      case 'gate_resumed':
        add(row, 'waiting', (Date.parse(e.ts) - row.pausedAt) / 1000);
        delete row.pausedAt;
        break;
      case 'review_recorded':
        if (e.round === 1) row.firstPass = e.verdict === 'PASS';
        break;
    }
  }
  return stats;
}

function timingLines(packs, events) {
  const rows = [...packTimings(events).values()];
  const sum = key => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
  const durations = [['implement', '实现'], ['review', '审查'], ['verify', '验证'], ['prepare', '派单准备'], ['waiting', '等人']]
    .filter(([key]) => rows.some(row => row[key] != null))
    .map(([key, label]) => `${label} ${sum(key).toFixed(1)}s`);
  if (!durations.length) return [];
  const reviewed = rows.filter(row => row.firstPass !== undefined);
  // Undoing a verification failure or withdrawing a finding can reverse an escalation.
  const tier1 = packs.filter(pack => pack.initial_tier === 'tier1' && pack.commit);
  const sessions = sum('fresh') + sum('resume')
    ? `新开 ${sum('fresh')} 次，请求续用 ${sum('resume')} 次` : '暂无记录';
  const rate = (items, key) => {
    if (!items.length) return '暂无';
    const n = items.filter(item => item[key]).length;
    return `${n}/${items.length}（${Math.round(n / items.length * 100)}%）`;
  };
  return [
    `- 已记录耗时：${durations.join('，')}${sum('retry') ? `（其中验证重跑 ${sum('retry').toFixed(1)}s）` : ''}`,
    `- 外部派单：${sessions}；首审通过 ${rate(reviewed, 'firstPass')}，已提交的一档包自动升级 ${rate(tier1, 'escalated')}`
  ];
}

/**
 * Build the progress report a coordinator pastes to the human. Every number comes from the
 * ledger: state.json, events.jsonl, the acknowledged manifest snapshot, lesson cards and tech debt.
 * Per-package counts use the cumulative counters in state.json, so they never go backwards.
 */
export function buildProgressReport(ctx, { brief = false } = {}) {
  const { state, stateDir, config } = ctx;
  const paths = getStatePaths(stateDir);
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  // Redact each value on its own so patterns anchored to a whole ID still match.
  const show = (value) => redactor.redactString(String(value ?? ''));
  // Edits to manifest.json count only after they are acknowledged.
  const manifest = readManifest(paths.manifestSnapshotPath) ?? ctx.manifest;
  if (brief) return briefReport({ ...ctx, manifest }, show);
  const events = readEvents(paths.eventsPath);
  const shell = buildShellStatus(ctx, { events });
  const aborted = state.loop_status === 'ABORTED';
  const packs = state.pack_order.map((id) => state.packs[id]);

  const kind = (pack) => {
    if (pack.status === 'COMMITTED') return pack.completed_externally && !pack.commit ? 'external' : 'committed';
    if (aborted) return 'stopped';
    if (pack.status === 'PAUSED_FOR_HUMAN' && pack.gate) return 'waiting';
    if (pack.status === 'PENDING' && !pack.inflight_run && !pack.last_run_id) return 'pending';
    return 'active';
  };
  const kinds = packs.map(kind);
  const count = (name) => kinds.filter((value) => value === name).length;
  const pending = packs.filter((pack, index) => kinds[index] === 'pending');
  const blocked = pending.filter((pack) => {
    const packDef = getPackDef(manifest, pack.id);
    return packDef && !checkDependencies(state, packDef).satisfied;
  }).length;

  const waits = (id) => events.filter(({ type, pack_id: packId }) => type === 'gate_paused' && packId === id).length;
  const staleDrops = events.filter(({ type }) => type === 'stale_result_dropped').length;
  const cell = (text) => show(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const totalReworks = packs.reduce((total, pack) => total + getRepairRounds(pack), 0);
  const totalReviews = packs.reduce((total, pack) => total + (pack.review_rounds ?? 0), 0);
  const sameTool = events.filter(e => e.type === 'review_recorded' && e.review_mode === 'same_tool');

  // Event fields were redacted with the rules of their day; apply today's rules as well.
  const verifies = events.filter(({ type }) => type === 'verify_recorded');
  const cliVerifies = verifies.filter(({ source }) => source === 'cli');
  const cliRuns = cliVerifies.reduce((total, event) => total + Math.max(event.run_dirs?.length ?? 1, 1), 0);
  const lastVerify = verifies.at(-1);
  const verifyLine = lastVerify
    ? `最近一次 ${show(lastVerify.pack_id)} ${lastVerify.passed ? '通过' : '没通过'}（${lastVerify.source === 'cli' ? 'loop 实跑' : '自报'}${lastVerify.command ? `，\`${show(lastVerify.command)}\`` : ''}）；累计登记 ${verifies.length} 次：loop 实跑 ${cliVerifies.length} 次（含自动重跑共跑 ${cliRuns} 遍）、自报 ${verifies.length - cliVerifies.length} 次`
    : '还没有验证记录';

  const notes = packs.flatMap((pack) => {
    const note = pack.completion_note;
    if (note) return note.missing?.length ? [`${show(pack.id)}（缺：${note.missing.join('、')}）`] : [];
    const implemented = IMPLEMENTED.has(pack.status) || getRepairRounds(pack) > 0 || (pack.status === 'COMMITTED' && pack.commit);
    return implemented ? [`${show(pack.id)}（没有完成说明）`] : [];
  });

  const techDebt = readJsonSafe(paths.techDebtJsonPath, { items: [] }).items
    .filter(({ status }) => status !== 'FIXED').length;
  const activeId = state.active_pack_id ?? selectActivePack(state, manifest);
  const current = aborted ? null : state.packs[activeId];
  const statusLabel = (pack, packKind = kind(pack)) => {
    if (packKind === 'external') return 'loop 外完成';
    if (packKind === 'stopped') return label('ABORTED');
    if (packKind === 'active' && pack.status === 'PENDING') return '已派活';
    if (pack.status === 'REVIEW' && pack.evidence_pending) return '总控补证';
    if (pack.status === 'PAUSED_FOR_HUMAN' && pack.gate?.reason === 'CHOICE_NEEDED') return '要你定';
    return label(pack.status);
  };
  const phase = shell.question ? label(shell.now.phase) : current ? statusLabel(current) : label(shell.now.phase);
  const currentLine = aborted ? label('ABORTED')
    : current ? `${show(current.id)}「${show(current.title ?? current.id)}」，${phase}` : phase;

  const lines = [
    `## 进度（grow-loop report · ${label(state.loop_status)} · ${new Date().toISOString()}）`,
    '',
    aborted
      ? `- 工作包 ${packs.length} 个：已提交 ${count('committed')}，loop 外完成 ${count('external')}，已终止 ${count('stopped')}`
      : `- 工作包 ${packs.length} 个：已提交 ${count('committed')}，loop 外完成 ${count('external')}，进行中 ${count('active')}，等人 ${count('waiting')}，没开始 ${pending.length}${blocked ? `（其中 ${blocked} 个在等前置包）` : ''}`,
    `- 当前：${currentLine}`,
    `- 现在等你：${shell.question && !aborted ? show(shell.question.title) : '无'}`,
    `- 返工：共 ${totalReworks} 次（loop 让执行者回头修的轮数）；审查共 ${totalReviews} 轮`,
    ...(sameTool.length ? [`- 同工具只读复核 ${sameTool.length} 轮（${[...new Set(sameTool.map(e => show(e.pack_id)))].join('、')}），未验证跨模型独立性。`] : []),
    `- 机器验证：${verifyLine}`,
    ...finalChecks(state, manifest, show),
    ...timingLines(packs, events),
    ...tokenSummary(usageRows(events)),
    `- 完成说明缺段：${notes.length ? notes.join('、') : '无'}`,
    `- 待办 ${shell.pending.open_todos} 条，没修的技术债 ${techDebt} 条（本轮一起修 ${shell.pending.in_round_tech_debt} 条）`,
    `- 丢弃的旧派单结果：${staleDrops ? `${staleDrops} 次（派单已被取代，结果没记）` : '无'}`,
    ...packs.filter((pack) => pack.withdrawn_findings?.length).map((pack) =>
      `- ${show(pack.id)} 撤回 ${pack.withdrawn_findings.length} 条审查意见：${pack.withdrawn_findings.map(({ finding, reason }) => `「${show(finding.title)}」（${show(reason)}）`).join('；')}`),
    ...packs.filter((pack) => pack.choice_answers?.length).map((pack) =>
      `- ${show(pack.id)} 问过你 ${pack.choice_answers.length} 条取舍：${pack.choice_answers.map(({ title, label }) => `「${show(title)}」你选「${show(label)}」`).join('；')}`),
    '',
    '| 包 | 状态 | 返工 | 审查 | 等人 | 怎么过的 | 提交 |',
    '|---|---|---|---|---|---|---|',
    ...packs.map((pack) => `| ${show(pack.id)} | ${statusLabel(pack)} | ${getRepairRounds(pack)} | 一档审 ${getTierReviews(pack, 'tier1')} 次，二档审 ${getTierReviews(pack, 'tier2')} 次 | ${waits(pack.id)} 次 | ${pack.status === 'COMMITTED' ? cell(passedByLabel(pack.passed_by)) : '—'} | ${pack.commit?.sha?.slice(0, 7) ?? '—'} |`),
    '',
    ...lessonLines(ctx, events, show),
    '',
    ...coreIdeaLines(manifest, packs, show),
    `以上数字由 \`grow-loop report\` 从 state.json、events.jsonl、manifest.snapshot.json、${show(shell.lessons.project_dir)}/ 里的卡片和 tech-debt.json 算出。`
  ];
  return lines.join('\n') + '\n';
}

// Chat uses bounded ledger facts. Full questions and their options stay in the shell API.
function briefReport(ctx, show) {
  const { state } = ctx;
  const { now, packs, pending, core_ideas: ideas, question } = buildShellStatus(ctx);
  const done = packs.filter(p => p.status === 'COMMITTED');
  const external = done.filter(p => p.completed_externally && !p.commit).length;
  const total = `已完成 ${done.length}/${packs.length} 包` + (external ? `（外部 ${external}）` : '');
  const compact = (text, n) => {
    const chars = Array.from(show(text).replace(/\s+/g, ' ').trim());
    return chars.length > n ? chars.slice(0, n - 1).join('') + '…' : chars.join('');
  };
  const lines = [];
  const active = state.packs[state.active_pack_id ?? selectActivePack(state, ctx.manifest)];
  const finished = ['COMPLETED','ABORTED'].includes(state.loop_status);
  if (question) lines.push(`${question.options?.length ? '待你决定' : '待处理'} · ${compact(question.title, 42)}`);
  if (finished) {
    lines.push(state.loop_status === 'ABORTED' ? `已终止 · ${total}` : total);
    const verified = state.pack_order.filter(id => {
      const p = state.packs[id];
      return p.status === 'COMMITTED' && p.last_verify?.source === 'cli' && p.last_verify.passed;
    }).length;
    const reviewed = done.filter(p => p.passed_by?.kind === 'review' && !p.passed_by.changed_after_review?.length).length;
    lines.push(`实跑验证通过 ${verified} 包 · 审查通过 ${reviewed} 包`);
    lines.push(...finalChecks(state, ctx.manifest, show, true));
    const debt = readJsonSafe(ctx.paths.techDebtJsonPath, {items:[]}).items.filter(i => i.status !== 'FIXED').length;
    lines.push(`返修 ${state.pack_order.reduce((n,id) => n + getRepairRounds(state.packs[id]), 0)} 次 · 待办 ${pending.open_todos} 条 · 技术债 ${debt} 条`);
  } else {
    const id = active ? compact(active.id, 14) : '';
    const title = active && active.title !== active.id && !question ? ' ' + compact(active.title, 18) : '';
    const phase = now.reason === 'DISPATCH_UNCONFIRMED' ? '派单结果待核对，勿重派' :
      now.reason === 'EVIDENCE_INCOMPLETE' ? '总控补证' : label(now.phase);
    lines.push([total, id + title, question ? '' : phase].filter(Boolean).join(' · '));
    if (active && !question && ['REVIEW','COMMIT'].includes(now.phase)) {
      const verify = active.last_verify;
      const result = verify?.passed ? (verify.source === 'cli' ? '实跑验证通过' : '验证自报通过') : '';
      const by = active.passed_by;
      const review = by?.changed_after_review?.length ? '审查后有改动' :
        ({review:'审查通过', human:'人工放行', no_review:'未审查'})[by?.kind];
      const line = [result, review].filter(Boolean).join(' · ');
      if (line) lines.push(line);
    }
  }
  if (ideas?.stale_packs.length) {
    const ids = ideas.stale_packs;
    const list = ids.length <= 3 && ids.join('、').length <= 20 ? ids.map(id => compact(id, 20)).join('、') : ids.length + ' 个包';
    lines.push(`核心想法 v${ideas.version}${ideas.confirmed ? '' : '（未确认）'} · ${list} 按旧版完成。`);
  }
  return lines.join('\n') + '\n';
}

// Which lines a change of the core ideas took out and put in.
function ideaChange(ideas, show) {
  if (!Array.isArray(ideas.previous_items)) return '';
  const now = ideas.items.map(({ text }) => text);
  // Lines are counted, so taking out one of two equal lines counts as taking it out.
  const minus = (from, take) => {
    const left = [...take];
    return from.filter((text) => {
      const at = left.indexOf(text);
      if (at === -1) return true;
      left.splice(at, 1);
      return false;
    });
  };
  const removed = minus(ideas.previous_items, now);
  const added = minus(now, ideas.previous_items);
  const quote = (lines) => lines.map((text) => `「${show(text)}」`).join('');
  const reordered = !removed.length && !added.length && now.join('\n') !== ideas.previous_items.join('\n');
  return [removed.length && `；去掉${quote(removed)}`, added.length && `；新加${quote(added)}`, reordered && '；调整了顺序']
    .filter(Boolean).join('');
}

// After a change of the core ideas, the packages finished under an earlier version are listed for the human.
function coreIdeaLines(manifest, packs, show) {
  const ideas = manifest.core_ideas;
  if (!ideas?.items?.length) return [];
  const version = ideas.version ?? 1;
  const stale = packs.filter((pack) => pack.status === 'COMMITTED' && (pack.core_ideas_version ?? version) < version)
    .map((pack) => `${show(pack.id)}（第 ${pack.core_ideas_version} 版）`);
  return [
    '### 核心想法',
    '',
    `- 现在用第 ${version} 版，共 ${ideas.items.length} 条${ideas.confirmed === false ? '（AI 归纳，你还没看过）' : ''}`,
    `- 最近一次改：${ideas.changed_at ? `${show(ideas.changed_at.slice(0, 10))}，${show(ideas.reason)}${ideaChange(ideas, show)}` : '还没改过'}`,
    `- 按旧版做完的包：${stale.length ? `${stale.join('、')}，要不要返工由你定` : '无'}`,
    ''
  ];
}

function lessonLines(ctx, events, show) {
  const book = summarizeLessons(ctx, events);
  const list = (items) => items.length ? items.join('；') : '无';
  const titles = new Map([...book.project, ...book.shared].map(({ id, title }) => [id, title]));
  const added = book.added.map(({ id, title, pack_id: packId, by, shared_as: sharedAs }) =>
    `${show(id)}「${show(title)}」（${[packId && show(packId), by === 'human' ? '人工记录' : by && `${show(by)} 审查写的`].filter(Boolean).join(' · ')}${sharedAs ? `，已共用为 ${show(sharedAs)}` : ''}）`);
  const used = [...book.used].filter(([, ids]) => ids.size)
    .map(([packId, ids]) => `${show(packId)} 用了 ${[...ids].map(show).join('、')}`);
  return [
    '### 错题本',
    '',
    `- 本子：\`${show(book.projectRel)}/\`（本项目在用 ${book.active} 条）；共用：\`${show(book.sharedDir)}\`（在用 ${book.activeShared} 条）`,
    `- 这次新加：${list(added)}`,
    `- 每包用了哪几条：${list(used)}`,
    `- 等你点头共用：${list(book.pendingShare.map(({ id, title }) => `${show(id)}「${show(title)}」`))}${book.pendingShare.length ? '。同意就回「同意 <编号> 共用」' : ''}`,
    `- 这次停用：${list(book.disabled.map(({ id, reason }) => `${show(id)}${titles.has(id) ? `「${show(titles.get(id))}」` : ''}（${show(reason)}）`))}`,
    ...(book.warnings.length ? [`- 跳过的卡片：${book.warnings.map(show).join('；')}`] : [])
  ];
}
