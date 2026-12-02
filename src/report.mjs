import { getStatePaths, readEvents, readJsonSafe } from './state.mjs';
import { buildRedactor } from './redact.mjs';
import { checkDependencies } from './schedule.mjs';
import { buildShellStatus } from './shell-api.mjs';
import { getPackDef } from './router.mjs';

const PHASE_LABELS = {
  PENDING: '没开始',
  IMPLEMENT: '实现中',
  VERIFY: '验证中',
  REVIEW: '审查中',
  COMMIT: '待提交',
  READY_TO_COMMIT: '待提交',
  PAUSED_FOR_HUMAN: '等人',
  PAUSE_FOR_HUMAN: '等人',
  COMMITTED: '已提交',
  COMPLETED: '全部完成',
  ABORTED: '已终止'
};

const label = (status) => PHASE_LABELS[status] ?? status;

/**
 * Build the progress report a coordinator pastes to the human. Every number comes from
 * state.json, events.jsonl, lessons.json and tech-debt.json, so the report matches the ledger.
 */
export function buildProgressReport(ctx) {
  const { state, stateDir, config, manifest } = ctx;
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const events = readEvents(getStatePaths(stateDir).eventsPath);
  const shell = buildShellStatus(ctx);
  const packs = state.pack_order.map((id) => state.packs[id]);
  const count = (predicate) => packs.filter(predicate).length;

  const committed = count((pack) => pack.status === 'COMMITTED');
  const waiting = count((pack) => pack.status === 'PAUSED_FOR_HUMAN');
  const pending = packs.filter((pack) => pack.status === 'PENDING');
  const blocked = pending.filter((pack) => {
    const packDef = getPackDef(manifest, pack.id);
    return packDef && !checkDependencies(state, packDef).satisfied;
  }).length;
  const active = packs.length - committed - waiting - pending.length;
  const sum = (field) => packs.reduce((total, pack) => total + (pack[field] ?? 0), 0);

  const verifies = events.filter(({ type }) => type === 'verify_recorded');
  const cliRuns = verifies.filter(({ source }) => source === 'cli').length;
  const lastVerify = verifies.at(-1);
  const verifyLine = lastVerify
    ? `最近一次 ${lastVerify.pack_id} ${lastVerify.passed ? '通过' : '没通过'}（${lastVerify.source === 'cli' ? 'loop 实跑' : '自报'}${lastVerify.command ? `，\`${lastVerify.command}\`` : ''}）；累计 loop 实跑 ${cliRuns} 次、自报 ${verifies.length - cliRuns} 次`
    : '还没有验证记录';

  const lastImplementation = new Map(events.filter(({ type }) => type === 'implement_completed')
    .map((event) => [event.pack_id, event]));
  const notes = state.pack_order.filter((id) => lastImplementation.has(id)).flatMap((id) => {
    const note = lastImplementation.get(id).completion_note;
    if (!note) return [`${id}（没有完成说明）`];
    return note.missing?.length ? [`${id}（缺：${note.missing.join('、')}）`] : [];
  });

  const techDebt = readJsonSafe(getStatePaths(stateDir).techDebtJsonPath, { items: [] }).items
    .filter(({ status }) => status !== 'FIXED').length;
  const now = shell.now;
  const current = now.pack_id ? state.packs[now.pack_id] : null;
  const lines = [
    `## 进度（grow-loop report · ${label(state.loop_status)} · ${new Date().toISOString()}）`,
    '',
    `- 工作包 ${packs.length} 个：已提交 ${committed}，进行中 ${active}，等人 ${waiting}，没开始 ${pending.length}${blocked ? `（其中 ${blocked} 个在等前置包）` : ''}`,
    `- 当前：${current ? `${current.id}「${current.title ?? current.id}」，${label(now.phase)}` : label(now.phase)}`,
    `- 返工：一档 ${sum('tier1_repairs')} 次，二档 ${sum('tier2_repairs')} 次；审查 ${sum('review_rounds')} 轮`,
    `- 机器验证：${verifyLine}`,
    `- 停下等人：累计 ${events.filter(({ type }) => type === 'gate_paused').length} 次${shell.question ? `；现在等你：${shell.question.title}` : ''}`,
    `- 完成说明缺段：${notes.length ? notes.join('、') : '无'}`,
    `- 待办 ${shell.pending.open_todos} 条，没修的技术债 ${techDebt} 条（本轮一起修 ${shell.pending.in_round_tech_debt} 条），教训草稿 ${shell.pending.lesson_drafts} 条`,
    '',
    '| 包 | 状态 | 返工（一档/二档） | 审查轮次 | 提交 |',
    '|---|---|---|---|---|',
    ...packs.map((pack) => `| ${pack.id} | ${label(pack.status)} | ${pack.tier1_repairs ?? 0}/${pack.tier2_repairs ?? 0} | ${pack.review_rounds ?? 0} | ${pack.commit?.sha?.slice(0, 7) ?? (pack.completed_externally ? 'loop 外完成' : '—')} |`),
    '',
    '以上数字由 `grow-loop report` 从 state.json 和 events.jsonl 算出。'
  ];
  return redactor.redactString(lines.join('\n') + '\n');
}
