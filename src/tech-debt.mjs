import fs from 'node:fs';
import { getStatePaths, readJsonSafe, writeJsonAtomic } from './state.mjs';
import { buildRedactor } from './redact.mjs';

export function inRoundTechDebt(stateDir, packId) {
  const { techDebtJsonPath } = getStatePaths(stateDir);
  const store = readJsonSafe(techDebtJsonPath, { items: [] });
  return store.items.filter((item) => item.pack_id === packId && item.status === 'IN_ROUND')
    .map(({ finding }) => finding);
}

function renderTechDebtMarkdown(filePath, store) {
  const lines = ['# grow-loop Non-Blocking Tech Debt', ''];
  if (store.legacy_markdown) lines.push('## 旧记录', '', store.legacy_markdown, '');
  lines.push('## 审查记录', '');

  for (const item of store.items) {
    const { severity, title, locator, detail } = item.finding;
    const entry = `**[${severity}]** ${title}${locator ? ` (\`${locator}\`)` : ''}${detail ? `: ${detail}` : ''}`.replace(/[\r\n]+/g, ' ');
    const origin = `${item.pack_id} · Review Round ${item.review_round}`;
    if (item.status === 'FIXED') {
      lines.push(`- ~~${entry}~~ — 已修（${item.confirmed_by ? `${item.confirmed_by}确认` : `在 ${item.fixed_in_pack} 修掉`}） · ${origin}`);
    } else {
      const state = item.status === 'IN_ROUND' ? '本轮一起修' : item.not_raised ? '待办（审查没再提，不算已修）' : '待办';
      lines.push(`- ${entry} — ${state} · ${origin}`);
    }
  }
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
}

/**
 * Record a review's non-blocking findings. `prior` lists [title, locator, verdict] for the earlier in-round
 * items: only `fixed` marks one fixed, with `confirmedBy` naming the review that said so.
 * An item the review does not mention stays open; a passing review moves it to the backlog as not raised.
 */
export function recordReviewTechDebt(stateDir, config, packId, reviewRound, findings, passed, { prior = null, confirmedBy = null } = {}) {
  const { techDebtJsonPath, techDebtMdPath } = getStatePaths(stateDir);
  let store = readJsonSafe(techDebtJsonPath);
  if (!store) {
    if (!findings.length) return 0;
    const legacy = fs.existsSync(techDebtMdPath) ? fs.readFileSync(techDebtMdPath, 'utf8') : '';
    store = { legacy_markdown: legacy, items: [] };
  }

  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  // Include already written items from this round so a retry can reuse them.
  const previous = store.items.filter((item) => item.pack_id === packId &&
    (item.status === 'IN_ROUND' || item.last_reported_round === reviewRound));
  if (!previous.length && !findings.length) return 0;

  const status = passed ? 'PENDING' : 'IN_ROUND';
  const createdAt = new Date().toISOString();
  for (const raw of findings) {
    const finding = redactor.redactValue({ ...raw, title: raw.title || raw.summary || 'Unnamed item' });
    const index = previous.findIndex((item) => item.finding.title === finding.title);
    if (index === -1) {
      store.items.push({ pack_id: packId, review_round: reviewRound, last_reported_round: reviewRound, created_at: createdAt, status, finding });
    } else {
      const [item] = previous.splice(index, 1);
      Object.assign(item, { finding, status, last_reported_round: reviewRound });
      delete item.fixed_in_pack;
    }
  }
  for (const item of previous) {
    if (item.status !== 'IN_ROUND') continue;
    const verdict = prior?.find(([title, locator]) => title === item.finding.title
      && (locator == null || locator === (item.finding.locator ?? null)))?.[2];
    if (verdict === 'fixed') {
      Object.assign(item, { status: 'FIXED', fixed_in_pack: packId, last_reported_round: reviewRound });
      if (confirmedBy) item.confirmed_by = redactor.redactString(confirmedBy);
    } else if (passed) {
      Object.assign(item, { status: 'PENDING', last_reported_round: reviewRound });
      if (verdict !== 'open') item.not_raised = true;
    }
  }

  writeJsonAtomic(techDebtJsonPath, store);
  renderTechDebtMarkdown(techDebtMdPath, store);
  return findings.length;
}

export function deferInRoundTechDebt(stateDir, packId) {
  const { techDebtJsonPath, techDebtMdPath } = getStatePaths(stateDir);
  const store = readJsonSafe(techDebtJsonPath, { items: [] });
  const items = store.items.filter((item) => item.pack_id === packId && item.status === 'IN_ROUND');
  if (!items.length) return;
  for (const item of items) item.status = 'PENDING';
  writeJsonAtomic(techDebtJsonPath, store);
  renderTechDebtMarkdown(techDebtMdPath, store);
}
