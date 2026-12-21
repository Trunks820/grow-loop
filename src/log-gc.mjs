import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { appendEvent, loadWorkspace, readEvents } from './state.mjs';

const streams = ['stdout', 'stderr'];
const day = 86400000;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// The verification report always links cmd-N streams. They are outside the
// dispatch allowlist. A bare filename or unfamiliar path protects all runs.
function logReferences(values) {
  const refs = new Set();
  for (const value of values) {
    const text = JSON.stringify(value)?.replace(/\\+/g, '/') ?? '';
    for (const match of text.matchAll(/std(?:out|err)\.log/gi)) {
      const prefix = text.slice(Math.max(0, match.index - 320), match.index);
      if (/-verify(?:-retry)?-[a-z0-9]{6}\/cmd-\d+\/$/i.test(prefix)) continue;
      const run = prefix.match(/(\d{4}-\d\d-\d\dT[\d-]+Z-(?:implement|review)-[^/"]+)\/$/i);
      refs.add(run ? run[1].toLowerCase() : '*');
    }
  }
  return run => refs.has('*') || refs.has(run.toLowerCase());
}

function regular(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw Error('不是独立的普通文件');
  return stat;
}

function checkDir(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(dir, fs.realpathSync.native(dir))) {
    throw Error('不处理链接或重定向目录');
  }
}

function runPath(ctx, id, run) {
  if (![id, run].every(part => typeof part === 'string' && /^[\p{L}\p{N}_%-][\p{L}\p{N}_.%-]*$/u.test(part)
      && !part.endsWith('.')) || !/^\d{4}-\d\d-\d\dT.+Z-(implement|review)-.+-[a-zA-Z0-9]{6}$/.test(run)) {
    throw Error('无法识别运行目录');
  }
  const packDir = path.join(ctx.paths.runsDir, id);
  const dir = path.join(packDir, run);
  for (const folder of [ctx.stateDir, ctx.paths.runsDir, packDir, dir]) checkDir(folder);
  return dir;
}

function signature(file) {
  const stat = regular(file);
  return stat && digest([stat.dev, stat.ino, stat.birthtimeMs, stat.mtimeMs, stat.size]);
}

function document(file) {
  const stat = regular(file);
  if (!stat) return '';
  if (stat.size > 4 * 1024 * 1024) throw Error('引用文件过大，保留日志。');
  return fs.readFileSync(file, 'utf8');
}

// A truncated JSONL tail might still parse as JSON, but appending the next
// event would join two records on one line.
function closedHistory(file) {
  const stat = regular(file);
  if (!stat?.size || stat.size > 64 * 1024 * 1024) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const last = Buffer.alloc(1);
    return fs.readSync(fd, last, 0, 1, stat.size - 1) === 1 && last[0] === 10;
  } finally { fs.closeSync(fd); }
}

// Even unmarked and prepared runs may link a different run's logs. Only
// examine the two known directory levels and stop before deleting anything
// if the reference inventory cannot be completed safely.
function* runDocuments(root) {
  let budget = 64 * 1024 * 1024;
  function* directories(parent) {
    checkDir(parent);
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw Error('运行目录包含链接，保留日志。');
      if (entry.isDirectory()) yield path.join(parent, entry.name);
    }
  }
  for (const pack of directories(root)) {
    for (const dir of directories(pack)) {
      checkDir(dir);
      for (const name of ['task.md', 'final.md']) {
        const text = document(path.join(dir, name));
        budget -= Buffer.byteLength(text);
        if (budget < 0) throw Error('引用文件总量过大，保留日志。');
        if (text) yield text;
      }
    }
  }
}

// Called only after the adapter, failure diagnosis and transition have consumed
// the streams. Verification command logs remain linked by verify-result.json.
export function markDispatchLogs(ctx, dir, id, result, transition) {
  try {
    const success = ['ready_for_verify', 'review_passed'].includes(transition?.outcome);
    const failure = ['repair_tier1', 'repair_tier2', 'escalated_tier2'].includes(transition?.outcome);
    if ((!success && !failure) || !['completed', 'failed'].includes(result.status) ||
        (success && (result.status !== 'completed' || result.exit_code !== 0))) return;
    const run = path.basename(dir);
    if (runPath(ctx, id, run) !== dir || !closedHistory(ctx.paths.eventsPath)) return;
    const logs = {};
    let empty = false;
    for (const stream of streams) {
      const file = path.join(dir, stream + '.log');
      const stat = regular(file);
      if (!stat) continue;
      if (!stat.size) empty = true;
      logs[stream] = signature(file);
    }
    if (Object.keys(logs).length) appendEvent(ctx.stateDir, ctx.config, {
      type: 'log_retention_recorded', pack_id: id, run_id: run, workspace: ctx.state.created_at,
      outcome: success ? 'success' : 'failure', receipt: digest(result), logs, empty
    });
  } catch { /* Missing metadata always means keep. */ }
}

function complete(state) {
  return state.loop_status === 'COMPLETED' && !state.active_pack_id && state.pack_order.length > 0 &&
    state.todos?.every(todo => ['expanded', 'forwarded', 'dismissed'].includes(todo.status)) &&
    Object.values(state.packs).every(p => p.status === 'COMMITTED' && p.commit?.sha &&
      Number.isFinite(Date.parse(p.completed_at)) && !p.gate && !p.inflight_run && !p.prepared_run &&
      !p.continue_pending && !p.last_verify?.environment_retry_pending &&
      !p.pending_blocking_findings?.length && !p.pending_choices?.some(choice => !choice.answer));
}

function sweep(flags, dry, delivery, incoming) {
  const ctx = loadWorkspace(flags.repo, flags['state-dir'], { readOnly: true, allowPendingManifest: true });
  const { paths, config, state, stateDir } = ctx;
  const result = { dry_run: dry, candidates: [], bytes: 0, deleted: 0, skipped: 0 };
  const skip = reason => ({ ...result, reason });
  if (!complete(state) || ctx.manifestChange) return skip('workspace_not_complete');
  checkDir(stateDir);
  if (!closedHistory(paths.eventsPath) || ![paths.statePath, paths.manifestPath, paths.configPath, paths.manifestSnapshotPath]
    .every(regular)) return skip('missing_history');
  let events;
  try {
    events = readEvents(paths.eventsPath);
    if (events.some(e => typeof e?.type !== 'string' || !Number.isFinite(Date.parse(e.ts)))) {
      return skip('incomplete_history');
    }
  } catch { return skip('incomplete_history'); }
  const runs = events.filter(e => e.type === 'log_retention_recorded' && e.workspace === state.created_at);
  if (!runs.length) return skip('no_marked_runs');
  const evidence = document(paths.evidenceMdPath);
  if (!evidence) return skip('missing_evidence');
  const completion = digest([state.created_at, state.pack_order.map(id => [id, state.packs[id].completed_at])]);
  let receipt = events.find(e => e.type === 'logs_delivered' && e.completion === completion);
  if (!receipt) {
    if (!delivery) return skip('missing_delivery');
    receipt = appendEvent(stateDir, config, { type: 'logs_delivered', completion });
  }
  const delivered = Date.parse(receipt.ts);
  const now = Date.now();
  if (!(delivered <= now) || (delivered + 7 * day > now && !runs.some(e => e.empty === true))) {
    return skip('retention_period');
  }
  const referenced = logReferences([evidence, state, ctx.manifest, incoming, ...events]);
  let referencedByRun;
  try { referencedByRun = logReferences(runDocuments(paths.runsDir)); }
  catch { return skip('incomplete_references'); }
  const finished = new Map(events.filter(e => e.type === 'dispatch_finished').map(e => [e.run_id, e]));
  const ids = new Set(state.pack_order);
  for (const e of runs) {
    const { pack_id: id, run_id: run } = e;
    const days = e.outcome === 'success' ? 7 : e.outcome === 'failure' ? 30 : Infinity;
    const end = finished.get(run);
    if (!(ids.has(id) && end?.pack_id === id && typeof run === 'string' && !referenced(run) &&
      !referencedByRun(run) && Number.isFinite(days) &&
      Date.parse(state.created_at) <= Date.parse(e.ts) &&
      Date.parse(e.ts) <= Date.parse(state.packs[id].completed_at) &&
      Date.parse(state.packs[id].completed_at) <= delivered)) {
      result.skipped++;
      continue;
    }
    try {
      const dir = runPath(ctx, id, run);
      const record = JSON.parse(document(path.join(dir, 'result.json')));
      if (!['completed', 'failed'].includes(record.status) || end.status !== record.status ||
        (days === 7 && (record.status !== 'completed' || record.exit_code !== 0)) ||
        digest(record) !== e.receipt || logReferences([record])(run)) { result.skipped++; continue; }
      for (const stream of streams) {
        const file = path.join(dir, stream + '.log');
        const stat = regular(file);
        if (!stat || (stat.size && delivered + days * day > now) ||
            !e.logs?.[stream] || signature(file) !== e.logs[stream]) continue;
        if (!dry) {
          fs.unlinkSync(file);
          result.deleted++;
        }
        result.candidates.push(path.relative(stateDir, file));
        result.bytes += stat.size;
      }
    } catch { result.skipped++; }
  }
  if (result.deleted) appendEvent(stateDir, config, { type: 'logs_cleaned', count: result.deleted, bytes: result.bytes });
  return result;
}

export function collectLogs(flags, positionals) {
  if (positionals.length !== 1 || Object.keys(flags).some(key => !['repo', 'state-dir', 'dry-run', 'logs-only'].includes(key))
    || ['dry-run', 'logs-only'].some(key => key in flags && flags[key] !== true)
    || (!flags['dry-run'] && !flags['logs-only'])) throw Error('请使用 gc --dry-run 预览，或 gc --logs-only 清理。');
  return sweep(flags, Boolean(flags['dry-run']), false);
}

export function maintainLogs(flags, delivery = false, incoming) {
  try { sweep(flags, false, delivery, incoming); } catch { /* Maintenance must not block delivery. */ }
}
