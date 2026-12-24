import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { packAcceptance } from './acceptance.mjs';

// Only bind a local handoff explicitly supplied to the CLI. Never take an output
// path from the contents of an imported plan.
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const marker = '<!doctype html><!-- grow-loop progress v1 -->';
const progressName = 'task.loop.html';
const phase = {
  PENDING: 'planned', VERIFY: 'verifying', REVIEW: 'reviewing',
  PAUSED_FOR_HUMAN: 'waiting', READY_TO_COMMIT: 'ready', COMMITTED: 'committed'
};

function readSource(file) {
  const source = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!/^grow-me session .+ \/ revision \d+$/.test(source.upstream_source)) return null;
  return { ...source, key: hash([source.upstream_source, source.packs]) };
}

export function bindProgress(state, manifest, file) {
  if (path.basename(file) !== 'task.manifest.json') return false;
  const source = readSource(file);
  if (!source) return false;
  const defs = new Map(manifest.packs.map(p => [p.id, p]));
  if (!Array.isArray(source.packs) || !source.packs.length ||
      source.packs.some(p => defs.get(p.id)?.handoff?.source !== source.upstream_source)) {
    throw Error('交接清单与当前 Loop 的任务来源不一致。');
  }
  const dir = fs.realpathSync(path.dirname(path.resolve(file)));
  state.plan_progress = [...(state.plan_progress ?? []).filter(link => link.dir !== dir), { dir, key: source.key }];
  return true;
}

function workStatus(pack, aborted) {
  if (!pack) return 'removed';
  if (pack.status === 'COMMITTED') return pack.completed_externally ? 'external' : 'committed';
  if (aborted) return 'stopped';
  if (pack.status === 'IMPLEMENT') return pack.repair_rounds || pack.tier1_repairs || pack.tier2_repairs || pack.escalated ? 'repair' : 'developing';
  if (pack.status === 'REVIEW' && pack.evidence_pending?.length) return 'evidence';
  return phase[pack.status] ?? 'unknown';
}

export function checksFor(original, def, pack) {
  const current = new Map((pack?.committed_acceptance ?? packAcceptance(def)).map(c => [c.id, c]));
  const results = new Map((pack?.last_review?.acceptance ?? []).map(c => [c.id, c.result]));
  const missing = new Set(pack?.evidence_pending?.map(c => c.id));
  const changed = pack?.passed_by?.changed_after_review?.length || pack?.review_changed_questions ||
    (pack?.last_review && (pack.status === 'VERIFY' || pack.last_verify?.at > pack.last_review.at));
  return packAcceptance(original).map(c => {
    const next = current.get(c.id);
    if (!next || !pack) return [c.id, 'stale'];
    if (next.checker === 'human' || c.checker === 'human') return [c.id, 'human'];
    if (missing.has(c.id)) return [c.id, 'evidence'];
    if (changed) return [c.id, 'stale'];
    const result = results.get(c.id);
    if (result === 'pass') {
      if (pack.status === 'IMPLEMENT' || pack.inflight_run?.stage === 'implement') return [c.id, 'stale'];
      return [c.id, c.text === next.text && c.final === next.final && JSON.stringify(c.evidence) === JSON.stringify(next.evidence) ? 'passed' : 'revised'];
    }
    if (result === 'fail') return [c.id, 'failed'];
    if (result === 'no_evidence') return [c.id, pack.evidence_note ? 'stale' : 'evidence'];
    return [c.id, 'unverified'];
  });
}

// One criterion may belong to several packages. Never let the last pass hide
// untested work, a human check or a failure in another package.
const priority = ['passed', 'revised', 'unverified', 'stale', 'human', 'evidence', 'failed'];
export function progressSnapshot(state, manifest, source) {
  const defs = new Map(manifest.packs.map(p => [p.id, p]));
  const work = [], checks = new Map();
  for (const original of source.packs) {
    const def = defs.get(original.id);
    const pack = def?.handoff?.source === source.upstream_source ? state.packs[original.id] : null;
    work.push([original.id, workStatus(pack, state.loop_status === 'ABORTED')]);
    for (const [id, result] of checksFor(original, def, pack)) {
      if (priority.indexOf(result) > priority.indexOf(checks.get(id))) checks.set(id, result);
    }
  }
  return { key: source.key, work, checks: [...checks] };
}

function renderFrame(snapshot, updated) {
  const json = JSON.stringify({ ...snapshot, updated }).replaceAll('<', '\\u003c');
  return marker + '<!--' + hash(snapshot) + '--><meta charset="utf-8"><title>Grow Loop</title>\n' +
    '<script>if(parent!==window)parent.postMessage(' + json + ',"*")</script>';
}

function parseFrame(text) {
  if (!text.startsWith(marker)) return null;
  try {
    const message = text.match(/\n<script>if\(parent!==window\)parent\.postMessage\((.+),"\*"\)<\/script>$/);
    if (!message) return null;
    const { key, work, checks, updated } = JSON.parse(message[1]);
    const snapshot = { key, work, checks };
    return text === renderFrame(snapshot, updated) ? snapshot : null;
  } catch { return null; }
}

// A plan may be in the repository. Only recognize a status file for its own
// bound export, never an unrelated file with the same basename.
export function progressFiles(repoDir, links = []) {
  const found = [];
  for (const { dir, key } of links) {
    const target = path.join(dir, progressName);
    const rel = path.relative(repoDir, target);
    if (path.isAbsolute(rel) || rel.startsWith('..' + path.sep)) continue;
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.size > 2_000_000) continue;
      const text = fs.readFileSync(target, 'utf8');
      if (parseFrame(text)?.key === key) {
        found.push(rel.split(path.sep).join('/'));
      }
    } catch { /* fail closed: ordinary worktree checks still apply */ }
  }
  return found;
}

function publish(state, manifest, link) {
  const { dir, key } = link;
  if (path.relative(fs.realpathSync(dir), dir)) throw Error('交接目录已变化');
  const file = path.join(dir, 'task.manifest.json');
  if (!fs.lstatSync(file).isFile()) throw Error('缺少原交接清单');
  const source = readSource(file);
  if (!source || key !== source.key) throw Error('交接版本已变化');
  const target = path.join(dir, progressName);
  const snapshot = progressSnapshot(state, manifest, source);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || stat.size > 2_000_000) throw Error('进度路径被占用');
    const previous = parseFrame(fs.readFileSync(target, 'utf8'));
    if (!previous) throw Error('已有同名文件');
    if (JSON.stringify(previous) === JSON.stringify(snapshot)) return;
  }
  // A sandboxed file:// iframe relays only IDs, stage codes and the timestamp.
  const data = renderFrame(snapshot, state.updated_at);
  const temp = target + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
  try { fs.renameSync(temp, target); }
  finally { fs.rmSync(temp, { force: true }); }
}

// A missing or read-only export directory must not undo a successful transition.
export function publishProgress(state, manifest) {
  let ok = true;
  for (const link of state.plan_progress ?? []) {
    try { publish(state, manifest, link); }
    catch {
      ok = false;
      process.stderr.write('[grow-loop] 网页进度未更新，请核对原交接清单、目录权限及 task.loop.html。Loop 状态已保留。\n');
    }
  }
  return ok;
}
