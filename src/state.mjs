import fs from 'node:fs';
import { questionGroups, reconcilePackRequirements, reconcileQuestionScopes, refreshQuestions } from './question-scope.mjs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { buildRedactor, defaultRedactor } from './redact.mjs';
import { dependencyGraph, selectActivePack, validateDependencies } from './schedule.mjs';

import { ensureDir, writeJsonAtomic } from './io.mjs';
import { projectWorkspace } from './workspace.mjs';
import { publishProgress } from './plan-progress.mjs';
export { ensureDir, writeJsonAtomic };
export const DEFAULT_STATE_DIR_NAME = '.loop';

function sameDirectory(left, right) {
  return path.relative(fs.realpathSync.native(left), fs.realpathSync.native(right)) === '';
}

function resolveWorkspace(repoDir, explicitStateDir) {
  const baseRepo = path.resolve(repoDir || process.cwd());
  const raw = explicitStateDir || process.env.GROW_LOOP_STATE_DIR;
  let stateDir;
  if (raw) {
    stateDir = path.resolve(baseRepo, raw);
  } else {
    const { loopDir } = projectWorkspace(baseRepo);
    const legacy = path.join(baseRepo, DEFAULT_STATE_DIR_NAME);
    const candidates = [loopDir, legacy].filter(dir => fs.existsSync(getStatePaths(dir).statePath));
    if (candidates.length > 1 && !sameDirectory(loopDir, legacy)) {
      throw new Error('Both the Grow workspace and .loop contain state. Choose one with --state-dir: ' + candidates.join(' or '));
    }
    stateDir = candidates[0] || loopDir;
  }
  // Validate before init (including --force) can replace any file.
  const missing = Symbol();
  const state = readJsonSafe(getStatePaths(stateDir).statePath, missing);
  if (state === missing) return { stateDir, state: null };
  if (typeof state?.repo_dir !== 'string' || !path.isAbsolute(state.repo_dir)
    || !fs.existsSync(state.repo_dir) || !sameDirectory(baseRepo, state.repo_dir)) {
    throw new Error('Workspace state does not match this repository. Check --repo and --state-dir.');
  }
  return { stateDir, state };
}

export function resolveStateDir(repoDir, explicitStateDir) {
  return resolveWorkspace(repoDir, explicitStateDir).stateDir;
}

export function getStatePaths(stateDir) {
  return {
    stateDir,
    configPath: path.join(stateDir, 'config.json'),
    manifestPath: path.join(stateDir, 'manifest.json'),
    manifestSnapshotPath: path.join(stateDir, 'manifest.snapshot.json'),
    statePath: path.join(stateDir, 'state.json'),
    baselinePath: path.join(stateDir, 'baseline.json'),
    eventsPath: path.join(stateDir, 'events.jsonl'),
    lessonsJsonPath: path.join(stateDir, 'lessons.json'),
    techDebtJsonPath: path.join(stateDir, 'tech-debt.json'),
    techDebtMdPath: path.join(stateDir, 'tech-debt.md'),
    probeCachePath: path.join(stateDir, 'probe-cache.json'),
    runsDir: path.join(stateDir, 'runs'),
    artifactsDir: path.join(stateDir, 'artifacts'),
    evidenceMdPath: path.join(stateDir, 'evidence.md')
  };
}

export function readJsonSafe(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function readVerificationBaseline(filePath) {
  const missing = Symbol();
  try {
    const baseline = readJsonSafe(filePath, missing);
    if (baseline === missing) return null;
    if (Array.isArray(baseline?.failures) && baseline.failures.every((name) => typeof name === 'string' && name)) {
      return baseline;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new Error('baseline.json 的失败名单无效，请运行 grow-loop verify --record-baseline 重新记录。');
}

export function validateManifest(manifest) {
  if (!Array.isArray(manifest?.packs)) {
    throw new Error('Manifest must be a JSON object with a packs array.');
  }
  const ids = new Set();
  for (const pack of manifest.packs) {
    if (typeof pack?.id !== 'string' || !pack.id.trim() || ids.has(pack.id)) {
      throw new Error('Each manifest pack must have a unique non-empty string id.');
    }
    ids.add(pack.id);
  }
}

/**
 * Check plan decisions on manifests entering the workspace. Stored snapshots skip this check
 * so an older entry cannot block the command that repairs it.
 */
export function validateDecisions(manifest, redactor = defaultRedactor) {
  for (const pack of manifest.packs) {
    if (pack.decisions === undefined) continue;
    const label = `Pack ${redactor.redactString(pack.id)} decisions`;
    if (!Array.isArray(pack.decisions)) throw new Error(`${label} must be an array.`);
    pack.decisions.forEach((entry, index) => {
      const item = `${label}[${index}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`${item} must be an object with question and decision.`);
      }
      if (typeof entry.question !== 'string' || !entry.question.trim()) {
        throw new Error(`${item}.question must be a non-empty string.`);
      }
      if (typeof entry.decision !== 'string' || !entry.decision.trim()) {
        const hint = Object.hasOwn(entry, 'answer') ? ' Rename answer to decision.' : '';
        throw new Error(`${item}.decision must be a non-empty string with the verbatim answer.${hint}`);
      }
      if (entry.at != null && typeof entry.at !== 'string') {
        throw new Error(`${item}.at must be a string or null.`);
      }
    });
  }
}

export function readManifest(filePath) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('Manifest must contain valid JSON.');
    throw error;
  }
  validateManifest(manifest);
  return manifest;
}

const eventsCache = new Map();

export function readEvents(eventsPath) {
  let stat;
  try {
    stat = fs.statSync(eventsPath);
  } catch {
    eventsCache.delete(eventsPath);
    return [];
  }
  const cached = eventsCache.get(eventsPath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.events.slice();
  }
  const raw = fs.readFileSync(eventsPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const events = raw.map((line) => JSON.parse(line));
  if (eventsCache.size >= 16) eventsCache.delete(eventsCache.keys().next().value);
  eventsCache.set(eventsPath, { size: stat.size, mtimeMs: stat.mtimeMs, events });
  return events.slice();
}

export function appendEvent(stateDir, config, event) {
  const { eventsPath } = getStatePaths(stateDir);
  ensureDir(stateDir);
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const record = redactor.redactValue({
    ts: new Date().toISOString(),
    ...event
  });
  fs.appendFileSync(eventsPath, JSON.stringify(record) + '\n', 'utf8');
  return record;
}

/**
 * Ensure .loop/ is ignored in <repo>/.gitignore when stateDir resides inside <repo>.
 * Returns { updated: boolean, reason: string }.
 */
export function ensureGitignoreEntry(repoDir, stateDir) {
  const absRepo = path.resolve(repoDir);
  const absState = path.resolve(stateDir);
  const rel = path.relative(absRepo, absState).replace(/\\/g, '/');

  // External state directory (e.g., Obsidian vault): do not modify repo .gitignore
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { updated: false, reason: 'external_state_dir' };
  }

  const entry = `${rel.replace(/\/+$/, '')}/`;
  const gitignorePath = path.join(absRepo, '.gitignore');
  let content = '';
  if (fs.existsSync(gitignorePath)) {
    content = fs.readFileSync(gitignorePath, 'utf8');
    const lines = content.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(entry) || lines.includes(entry.replace(/\/$/, ''))) {
      return { updated: false, reason: 'already_ignored', entry };
    }
  }

  const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
  const block = `${prefix}\n# grow-loop local state (auto-added)\n${entry}\n`;
  fs.writeFileSync(gitignorePath, content + block, 'utf8');
  return { updated: true, reason: 'added', entry, gitignorePath };
}

export function createInitialPackState(packDef) {
  return {
    id: packDef.id,
    title: packDef.title || packDef.id,
    status: 'PENDING',
    risk: packDef.risk || 'medium',
    initial_tier: null,
    current_tier: null,
    active_instance: null,
    escalated: false,
    escalation_reason: null,
    tier1_repairs: 0,
    tier2_repairs: 0,
    review_rounds: 0,
    tier1_reviews: 0,
    tier2_reviews: 0,
    infra_failures: 0,
    last_session_id: null,
    last_session_route: null,
    last_run_id: null,
    inflight_run: null,
    prepared_run: null,
    last_verify: null,
    last_review: null,
    pending_blocking_findings: [],
    resolved_gates: {},
    gate: null,
    blast_radius: null,
    commit: null,
    completed_externally: null,
    base_commit: null,
    base_branch: null,
    start_worktree: null,
    started_at: null,
    completed_at: null
  };
}

export function invalidateSession(pack) {
  pack.last_session_id = null;
  pack.last_session_route = null;
  if (pack.inflight_run) pack.inflight_run.route_changed = true;
}

export function rememberSession(pack, sessionId, stage, instance, key) {
  const route = { id: sessionId, stage, instance, ...(key && { key }) };
  if (stage === 'review') {
    pack.review_session = route;
    return;
  }
  pack.last_session_id = sessionId;
  pack.last_session_route = route;
}

export function createInitialState(repoDir, stateDir, profileName, manifest) {
  const packDefs = manifest.packs || [];
  const packs = Object.fromEntries(packDefs.map((pack) => [pack.id, createInitialPackState(pack)]));
  const packOrder = packDefs.map((pack) => pack.id);
  return {
    schema_version: '0.1',
    repo_dir: path.resolve(repoDir),
    state_dir: path.resolve(stateDir),
    profile: profileName,
    loop_status: packOrder.length > 0 ? 'RUNNING' : 'IDLE',
    active_pack_id: selectActivePack({ packs, pack_order: packOrder, active_pack_id: null }, manifest),
    pack_order: packOrder,
    packs,
    todos: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
}

/**
 * Sync the confirmed manifest while retaining historical pack records.
 */
export function syncManifestIntoState(state, manifest) {
  const order = [];
  let groups;
  for (const p of manifest.packs || []) {
    order.push(p.id);
    if (!Object.hasOwn(state.packs, p.id)) {
      Object.defineProperty(state.packs, p.id, {
        value: createInitialPackState(p), enumerable: true, writable: true, configurable: true
      });
    } else if (state.packs[p.id].status !== 'COMMITTED') {
      state.packs[p.id].title = p.title || state.packs[p.id].title;
      state.packs[p.id].risk = p.risk || state.packs[p.id].risk;
    }
    if (state.packs[p.id].questions_changed) {
      groups ??= questionGroups(manifest);
      refreshQuestions(state, state.packs[p.id], manifest, groups, p);
    }
  }
  state.pack_order = order;
  const restart = ['COMPLETED', 'IDLE'].includes(state.loop_status)
    && order.some((id) => state.packs[id].status !== 'COMMITTED');
  state.active_pack_id = selectActivePack(state, manifest);
  if (restart) state.loop_status = 'RUNNING';
  return state;
}

export function saveState(stateDir, state) {
  const { statePath, manifestPath } = getStatePaths(stateDir);
  state.updated_at = new Date().toISOString();
  writeJsonAtomic(statePath, state);
  if (state.plan_progress?.length) {
    try { return publishProgress(state, readManifest(manifestPath)); }
    catch { process.stderr.write('[grow-loop] 未能读取清单同步网页，Loop 状态已保留。\n'); return false; }
  }
}

export function addScopeTodos(ctx, { packId, runId = null, texts, reason }) {
  if (!texts.length) return [];
  const { stateDir, config, state } = ctx;
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const todos = state.todos ??= [];
  const added = [];
  for (const text of texts) {
    const todo = {
      id: `T${String(todos.length + 1).padStart(3, '0')}`,
      pack_id: packId,
      run_id: runId,
      content: redactor.redactString(text),
      status: 'open',
      created_at: new Date().toISOString()
    };
    todos.push(todo);
    added.push(todo);
  }
  saveState(stateDir, state);
  for (const todo of added) appendEvent(stateDir, config, { type: 'todo_added', ...todo, reason });
  return added;
}

function describeManifestChanges(previous, manifest, config) {
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const secretField = /^(?:api[_-]?key|app[_-]?secret|(?:(?:access|refresh|auth)[_-]?)?token|password|passwd|cookie|authorization|secret(?:[_-]?key)?)$/i;

  function redactField(field, value) {
    if (secretField.test(field)) return '[REDACTED:SECRET]';
    if (Array.isArray(value)) return value.map((item) => redactField('', item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        redactor.redactString(key), redactField(key, item)
      ]));
    }
    return redactor.redactValue(value);
  }

  function fieldChanges(before, after, excluded) {
    const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
    fields.delete(excluded);
    return [...fields].filter((field) => !isDeepStrictEqual(before[field], after[field])).map((field) => ({
      field: redactor.redactString(field),
      old_value: Object.hasOwn(before, field) ? redactField(field, before[field]) : null,
      new_value: Object.hasOwn(after, field) ? redactField(field, after[field]) : null,
      ...(Object.hasOwn(before, field) ? {} : { old_missing: true }),
      ...(Object.hasOwn(after, field) ? {} : { new_missing: true })
    }));
  }

  const before = new Map(previous.packs.map((pack) => [pack.id, pack]));
  const after = new Map(manifest.packs.map((pack) => [pack.id, pack]));
  const oldOrder = [...before.keys()];
  const newOrder = [...after.keys()];
  const orderChanged = !isDeepStrictEqual(oldOrder.filter((id) => after.has(id)), newOrder.filter((id) => before.has(id)));
  const changedPacks = [];
  for (const [id, pack] of after) {
    if (!before.has(id)) continue;
    const fields = fieldChanges(before.get(id), pack, 'id');
    if (fields.length) changedPacks.push({ id: redactor.redactString(id), fields });
  }
  return {
    added_packs: newOrder.filter((id) => !before.has(id)).map(redactor.redactString),
    removed_packs: oldOrder.filter((id) => !after.has(id)).map(redactor.redactString),
    order_changed: orderChanged,
    ...(orderChanged ? {
      old_order: oldOrder.map(redactor.redactString),
      new_order: newOrder.map(redactor.redactString)
    } : {}),
    changed_packs: changedPacks,
    manifest_fields: fieldChanges(previous, manifest, 'packs')
  };
}

export class ManifestChangedError extends Error {
  constructor(pending) {
    super('Manifest changes are pending acknowledgment.');
    this.pending = pending;
  }
}

export function checkManifest(paths, manifest, config, { allowPendingManifest = false } = {}) {
  const snapshot = readManifest(paths.manifestSnapshotPath);
  const pending = snapshot && !isDeepStrictEqual(snapshot, manifest) ? {
    changes: describeManifestChanges(snapshot, manifest, config),
    ack_command: 'grow-loop manifest-ack --reason "<reason>"'
  } : null;
  if (pending && !allowPendingManifest) throw new ManifestChangedError(pending);
  return { snapshot, pending };
}

export function writeManifestWithReason(ctx, manifest, reason, source, details) {
  if (typeof reason !== 'string' || !reason.trim()) {
    throw new Error('Specify a non-empty --reason.');
  }
  validateManifest(manifest);
  validateDecisions(manifest, buildRedactor(ctx.config?.redaction?.extra_patterns || []));

  const { paths, config, stateDir, state } = ctx;
  const current = readManifest(paths.manifestPath);
  if (!current) throw new Error('Workspace manifest is missing.');
  const alreadyWritten = isDeepStrictEqual(current, manifest);
  // A manual edit made after loading the workspace must stay pending.
  const { snapshot, pending } = checkManifest(paths, current, config, {
    allowPendingManifest: source === 'manifest_ack' && alreadyWritten
  });
  const previous = snapshot || current;
  const changed = !isDeepStrictEqual(previous, manifest);
  if (!changed && !details) return null;
  // Check the graph only when it changes, so an older workspace keeps its other manifest writes.
  if (!isDeepStrictEqual(dependencyGraph(previous), dependencyGraph(manifest))) {
    validateDependencies(manifest, state.packs, buildRedactor(config?.redaction?.extra_patterns || []));
  }

  const changes = pending?.changes || describeManifestChanges(previous, manifest, config);
  const invalidated = reconcilePackRequirements(state, previous, manifest);
  if (!alreadyWritten) writeJsonAtomic(paths.manifestPath, manifest);
  appendEvent(stateDir, config, { type: 'manifest_changed', source, reason: reason.trim(), changes,
    ...(invalidated.length && { acceptance_invalidated: invalidated }), ...(details && { details }) });
  reconcileQuestionScopes(state, previous, manifest);
  syncManifestIntoState(state, manifest);
  saveState(stateDir, state);
  // A new snapshot marks the audited change as fully applied.
  if (changed) writeJsonAtomic(paths.manifestSnapshotPath, manifest);
  ctx.manifest = manifest;
  ctx.manifestChange = null;
  return changes;
}

export function writePackDefinition(ctx, packDef, reason, source, details) {
  const packs = ctx.manifest.packs.map((pack) => pack.id === packDef.id ? packDef : pack);
  writeManifestWithReason(ctx, { ...ctx.manifest, packs }, reason, source, { pack_id: packDef.id, ...details });
}

export function expandPackScope(ctx, packDef, files, reason, details) {
  const scopeFiles = [...new Set([...(packDef.scope_files || []), ...files])];
  const priorEstimate = Number(packDef.estimated_files);
  const estimatedFiles = Math.max(Number.isFinite(priorEstimate) ? priorEstimate : 0, scopeFiles.length);
  const changes = {
    added_files: scopeFiles.filter((file) => !packDef.scope_files?.includes(file)),
    estimated_files: estimatedFiles
  };
  writePackDefinition(ctx, { ...packDef, scope_files: scopeFiles, estimated_files: estimatedFiles },
    reason, 'pack_scope', { ...changes, ...details });
  return changes;
}

export function loadWorkspace(repoDir, explicitStateDir, options) {
  const { stateDir, state } = resolveWorkspace(repoDir, explicitStateDir);
  const paths = getStatePaths(stateDir);
  const config = readJsonSafe(paths.configPath);
  const manifest = readManifest(paths.manifestPath);
  if (!config || !manifest || !state) {
    throw new Error(
      `grow-loop state not initialized in "${stateDir}". Run "grow-loop init --profile <standard-test|live-smoke>" first.`
    );
  }
  const { snapshot, pending } = checkManifest(paths, manifest, config, options);
  if (!snapshot && !options?.readOnly) writeJsonAtomic(paths.manifestSnapshotPath, manifest);
  syncManifestIntoState(state, snapshot || manifest);
  return { stateDir, paths, config, manifest, state, manifestChange: pending };
}
