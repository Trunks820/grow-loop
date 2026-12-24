import { reportedUsage } from './adapters/usage.mjs';

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const fields = ['input', 'cache', 'output'];
const labels = new Map(Object.entries({ codex: 'Codex', claude: 'Claude', agy: 'agy', dsh: 'DSH', grok: 'Grok' }));

// Keep original receipts intact. The progress report uses only this numeric
// projection from the ledger. Evidence can also project pre-upgrade receipts.
export function tokenSnapshot(result) {
  const { kind, agent, transport, usage, session_id } = result;
  const acp = kind === 'acp' || transport === 'acp' ||
    (kind === 'auto' && !transport && typeof session_id === 'string' && session_id.startsWith('acp:'));
  const provider = kind === 'auto' ? agent : kind;
  const tool = acp ? 'ACP' : labels.get(provider) ?? '其他';
  const raw = reportedUsage(usage);
  const dsh = !acp && provider === 'dsh';
  const input = count(dsh ? usage?.sum_input_tokens : raw?.input_tokens);
  const cache = count(dsh ? usage?.sum_cache_read_tokens : raw?.cache_read_tokens);
  const output = count(dsh ? usage?.sum_output_tokens : raw?.output_tokens);
  const cumulative = acp || provider === 'codex' || provider === 'agy';
  const partial = dsh && Array.isArray(usage?.partial)
    ? fields.filter(k => usage.partial.includes(k === 'cache' ? 'sum_cache_read_tokens' : 'sum_' + k + '_tokens')) : [];
  return { tool, input, cache, output, cumulative, session: cumulative ? session_id ?? null : null, partial };
}

// Subtract like-for-like snapshots before computing non-cached Codex input.
// Never subtract across packages, roles, programs or actual session IDs.
export function usageRows(events, packs = new Map()) {
  const runs = new Map();
  for (const e of events) {
    if (!e.run_id || !['dispatch_started', 'dispatch_finished'].includes(e.type)) continue;
    const key = e.pack_id + '/' + e.run_id;
    const run = runs.get(key) ?? { pack: e.pack_id, id: e.run_id };
    if (e.type === 'dispatch_started') run.start = e;
    else run.finish = e;
    runs.set(key, run);
  }
  for (const [pack, entries] of packs) {
    for (const { run_id: id, result } of entries) {
      if (!result) continue;
      const key = pack + '/' + id;
      const run = runs.get(key) ?? { pack, id };
      run.result = result;
      runs.set(key, run);
    }
  }
  const previous = new Map();
  const rows = [];
  for (const { pack, id, start, finish, result } of runs.values()) {
    if (start?.executor_tool === 'self' || result?.kind === 'self' || start?.instance === 'self') continue;
    const snapshot = finish?.token_usage ?? (result && tokenSnapshot(result));
    const row = { pack, id, tool: snapshot?.tool ?? '未知工具', stage: start?.stage ?? result?.stage ?? finish?.stage,
      partial: snapshot?.partial ?? [] };
    rows.push(row);
    if (!snapshot || fields.every(k => count(snapshot[k]) === null)) {
      row.reason = '无记录';
      continue;
    }
    let base, key;
    if (snapshot.cumulative) {
      const session = snapshot.session;
      if (typeof session === 'string' && session && !session.includes('[REDACTED')) {
        key = JSON.stringify([pack, row.stage, start?.instance ?? result?.instance_id, row.tool, session]);
        base = previous.get(key);
      }
      if (start?.resumed_session && (!base || session !== start.resumed_session)) {
        if (key && !base) previous.set(key, snapshot);
        row.reason = '续用基线不明';
        continue;
      }
    }
    for (const field of fields) {
      const now = count(snapshot[field]);
      const before = base ? count(base[field]) : 0;
      row[field] = now === null || before === null ? null : count(now - before);
    }
    if (base && fields.some(k => count(snapshot[k]) !== null && snapshot[k] < base[k])) {
      row.reason = '累计值回退';
    } else if (row.tool === 'Codex' && row.input !== null && row.cache !== null) {
      row.fresh = count(row.input - row.cache);
      if (row.fresh === null) row.reason = '缓存计数异常';
    }
    if (key && !row.reason) previous.set(key, snapshot);
    if (!row.reason && fields.every(k => row[k] === null)) row.reason = '缺少可比计数';
  }
  return rows;
}

export function tokenSummary(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (r.reason) continue;
    const g = groups.get(r.tool) ?? { runs: 0, partial: new Set() };
    g.runs++;
    for (const k of [...fields, 'fresh']) {
      if (count(r[k]) === null) continue;
      if (r.partial.includes(k)) g.partial.add(k);
      g[k] = (g[k] ?? 0) + r[k];
      g[k + 'Count'] = (g[k + 'Count'] ?? 0) + 1;
    }
    groups.set(r.tool, g);
  }
  const lines = rows.length ? ['- 外部派单 Token（仅统计有回执的用量）'] : [];
  for (const [tool, g] of groups) {
    const show = k => !g[k + 'Count'] ? '—' : g[k] + (g.partial.has(k) || g[k + 'Count'] < g.runs ? '（部分）' : '');
    const fresh = tool === 'Codex' ? '，非缓存输入 ' + show('fresh') : '';
    lines.push('  - ' + tool + '（' + g.runs + ' 次）输入 ' + show('input') + fresh + '，缓存读取 ' + show('cache') + '，输出 ' + show('output'));
  }
  const missing = rows.filter(r => r.reason).length;
  if (missing) lines.push('  - ' + missing + ' 次派单缺少可核对的用量，未计入。');
  return lines;
}
