import { createHash } from 'node:crypto';

// Stage-specific effort never changes the chosen instance or model.
export function executorForPhase(cfg, phase, risk) {
  const levels = cfg.reasoning_effort_by_stage;
  if (levels == null) return cfg;
  if (!['codex', 'claude', 'acp', 'auto'].includes(cfg.kind) || typeof levels !== 'object' || Array.isArray(levels)) {
    throw new Error('reasoning_effort_by_stage 只支持 Codex、Claude 和 ACP 实例，需填写分阶段的配置对象。');
  }
  for (const [key, value] of Object.entries(levels)) {
    if (!['implement', 'repair', 'review', 'recheck', 'high_risk'].includes(key) ||
        typeof value !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(value)) {
      throw new Error('请检查 reasoning_effort_by_stage 的阶段名称和推理强度。');
    }
  }
  // High-risk work never inherits a cheaper repair/recheck setting by accident.
  const key = String(risk).toLowerCase() === 'high' ? 'high_risk' : phase;
  return levels[key] ? { ...cfg, reasoning_effort: levels[key] } : cfg;
}

function sessionKey(repo, pack, stage, instance, cfg, command) {
  // Include the model, adapter, arguments, and resolved binary. Exclude tuning and display fields.
  const { reasoning_effort, reasoning_effort_by_stage, auto_resume, timeout_sec, label, ...route } = cfg;
  return createHash('sha256').update(JSON.stringify([repo, pack.id, stage, instance, route, command?.cmd, ...(command?.stamp ? [command.stamp] : [])])).digest('hex');
}

export function sessionPlan({ state, pack, stage, instance, cfg, command, phase, flags, warnings }) {
  if (flags.fresh !== undefined && (flags.fresh !== true || flags.resume !== undefined)) {
    throw new Error('要强制新会话请单独传 --fresh，不能同时传 --resume。');
  }
  const key = sessionKey(state.repo_dir, pack, stage, instance, cfg, command);
  const review = stage === 'review';
  const saved = review ? pack.review_session : pack.last_session_route;
  const continuing = !review && pack.continue_pending;
  const retry = review ? phase === 'recheck' && pack.status === 'REVIEW'
    : phase === 'repair' && pack.status === 'IMPLEMENT';
  const persistent = !Array.isArray(cfg.extra_args) || !cfg.extra_args.some(arg => ['--ephemeral', '--no-session-persistence'].includes(arg));
  const supported = persistent && ((['acp', 'auto'].includes(cfg.kind) && command?.resumable) ||
    ['codex', 'claude'].includes(cfg.kind) || (cfg.kind === 'dsh' && !review) ||
    (cfg.kind === 'custom-cmd' && (!review || cfg.read_only_args?.length) && Array.isArray(cfg.resume_args) &&
      cfg.resume_args.some(arg => String(arg).includes('{{session_id}}'))));
  const automatic = supported && cfg.auto_resume !== false && !flags['task-file'] && (continuing || retry);
  let id = null;
  if (flags.resume !== undefined && flags.resume !== true) {
    if (typeof flags.resume !== 'string' || !flags.resume.trim()) throw new Error('请指定有效会话号。');
    id = flags.resume;
  } else if (!flags.fresh && (flags.resume === true || automatic)) {
    const run = pack.inflight_run;
    if (flags.resume === true && run?.stage === stage && run.instance === instance && !run.route_changed &&
        run.active_instance === pack.active_instance && (!run.session_key || run.session_key === key) && run.session_id) {
      id = run.session_id;
    } else if (saved?.instance === instance && saved.stage === stage &&
        (saved.key === key || (!saved.key && !review && (continuing || flags.resume === true))) &&
        (review ? pack.last_review?.reviewer === instance : pack.last_session_id === saved.id)) {
      id = saved.id;
    } else if (!review && !saved && instance === pack.active_instance && (flags.resume === true || continuing)) {
      id = pack.last_session_id ?? null; // Pre-route workspaces.
    }
  }
  if (!id && !flags.fresh && (flags.resume === true || (automatic && (continuing || saved)))) {
    warnings.push('当前阶段和执行实例没有可续的会话，本次会启动新会话。');
  }
  if (id && ['acp', 'auto'].includes(cfg.kind)) {
    const active = pack.inflight_run;
    if (!(saved?.id === id && saved.key === key) &&
        !(active?.session_id === id && active.session_key === key && !active.route_changed)) {
      throw Error('只能恢复本工作包、角色和实例已记录的 ACP 会话。');
    }
  }
  if (id) {
    if (typeof id !== 'string' || /^\s*-|[\r\n\0]/.test(id)) throw new Error('无效的会话号。');
    // Explicit overrides must not allow a known implementation session to become a reviewer.
    for (const other of Object.values(state.packs)) {
      if (other.last_session_id === id && (review || other.id !== pack.id)) {
        throw new Error('会话属于另一工作包、角色、实例或模型，请使用 --fresh。');
      }
      for (const route of [other.last_session_route, other.review_session, other.inflight_run]) {
        if (!route || (route.id ?? route.session_id) !== id) continue;
        const bound = route.key ?? route.session_key;
        if (other.id !== pack.id || route.stage !== stage || route.instance !== instance || (bound && bound !== key)) {
          throw new Error('会话属于另一工作包、角色、实例或模型，请使用 --fresh。');
        }
      }
    }
  }
  return { key, id };
}
