import { getStatePaths, readEvents, readJsonSafe, readManifest } from './state.mjs';
import { buildRedactor } from './redact.mjs';
import { checkDependencies, selectActivePack } from './schedule.mjs';
import { buildShellStatus } from './shell-api.mjs';
import { getPackDef, getRepairRounds, getTierReviews, passedByLabel } from './router.mjs';
import { summarizeLessons } from './lesson-cards.mjs';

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

/**
 * Build the progress report a coordinator pastes to the human. Every number comes from the
 * ledger: state.json, events.jsonl, the acknowledged manifest snapshot, lesson cards and tech debt.
 * Per-package counts use the cumulative counters in state.json, so they never go backwards.
 */
export function buildProgressReport(ctx) {
  const { state, stateDir, config } = ctx;
  const paths = getStatePaths(stateDir);
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  // Redact each value on its own so patterns anchored to a whole ID still match.
  const show = (value) => redactor.redactString(String(value ?? ''));
  // Edits to manifest.json count only after they are acknowledged.
  const manifest = readManifest(paths.manifestSnapshotPath) ?? ctx.manifest;
  const events = readEvents(paths.eventsPath);
  const shell = buildShellStatus(ctx);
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
    `- 机器验证：${verifyLine}`,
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
