import { getAdapter } from './adapters/index.mjs';
import { probeExecutable, runBoundedCommand, versionFromProbe } from './adapters/base.mjs';
import { appendEvent, getStatePaths, writeJsonAtomic } from './state.mjs';
import { buildRedactor } from './redact.mjs';
export { probeLocalReview } from './local-probe.mjs';

export async function probeDispatchVersion(ctx, command) {
  const result = await probeExecutable(command, {
    cwd: ctx.state.repo_dir,
    timeoutMs: ctx.config?.probe?.timeout_ms
  });
  return versionFromProbe(result);
}

/**
 * Instance-level capability discovery via bounded read-only probes.
 * Inspired by T3 Code's probe-first discovery, strictly enforcing Zero-Custody Auth:
 * never reads credential files, never executes paid LLM turns during probe.
 */
export async function probeAllInstances(ctx, options = {}) {
  const { stateDir, config } = ctx;
  const timeoutMs = options.timeoutMs ?? config?.probe?.timeout_ms ?? 8000;
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const executors = config?.executors || { self: { kind: 'self' } };

  const entries = Object.entries(executors).filter(([id]) => !options.routes || options.routes.has(id));
  const intelCfg = config?.code_intel || { tool: 'none' };
  const probeIntel = async () => {
    if (!intelCfg.tool || intelCfg.tool === 'none') {
      return { tool: 'none', available: false, status: 'disabled' };
    }
    const cmd = intelCfg.executable || intelCfg.tool;
    const probeRes = await runBoundedCommand(cmd, intelCfg.probe_args || ['--version'], {
      timeoutMs
    });
    return redactor.redactValue({
      tool: intelCfg.tool,
      available: probeRes.ok,
      status: probeRes.ok ? 'ready' : 'unavailable_graceful_skip',
      version: probeRes.ok ? (probeRes.stdout || probeRes.stderr).trim().split(/\r?\n/)[0].slice(0, 120) : null,
      error: probeRes.ok ? null : (probeRes.timedOut ? 'probe_timeout' : 'not_installed')
    });
  };

  // A startup check skips unused instances. Explicit full diagnostics keep their original scope.
  const [results, codeIntel] = await Promise.all([
    Promise.all(entries.map(async ([instanceId, instanceCfg]) => {
      const adapter = getAdapter(instanceCfg?.kind || 'self');
      const raw = await adapter.probe(instanceId, instanceCfg || {}, { timeoutMs, cwd: ctx.state.repo_dir });
      return redactor.redactValue(raw);
    })),
    probeIntel()
  ]);

  // The configured reviewer is checked the way a review dispatch checks it, before any package runs.
  const active = options.routes && ctx.state.packs[ctx.state.active_pack_id];
  const reviewer = active?.review_instance || config?.routing?.reviewer || config?.routing?.tier2 || config?.routing?.tier1 || 'self';
  const reviewerCfg = executors[reviewer];
  const reviewerWarning = reviewer === 'self' || (reviewerCfg && String(reviewerCfg.kind ?? 'self').toLowerCase() === 'self')
    ? `审查员「${reviewer}」是总控自己，派审查时会停下：在 routing.reviewer 指定另一个执行实例。`
    : !reviewerCfg ? `审查员「${reviewer}」不在 executors 里。`
      : !reviewerCfg.model ? `审查员「${reviewer}」没登记模型：在 executors.${reviewer} 里写上 "model"。` : null;

  const report = {
    probed_at: new Date().toISOString(),
    ...(options.routes && { scope: 'routed' }),
    ...(reviewerWarning && !(options.routes && config.review?.mode === 'none') && { review_warnings: [redactor.redactString(reviewerWarning)] }),
    zero_custody_notice: 'Probes inspect local CLI presence/status only. No credential files read; no paid LLM calls made. Probe OK does not guarantee server quota.',
    execution_context: '未核实受派会话内的工具调用权限。按本次任务核对实际沙箱、子进程和审批限制，未验证的能力标为未知。',
    instances: results,
    code_intel: codeIntel
  };

  const { probeCachePath } = getStatePaths(stateDir);
  writeJsonAtomic(probeCachePath, report);
  appendEvent(stateDir, config, {
    type: 'probe_completed',
    available_instances: results.filter((r) => r.available).map((r) => r.instance_id),
    unavailable_instances: results.filter((r) => !r.available).map((r) => ({ id: r.instance_id, error: r.error })),
    code_intel: codeIntel
  });

  return report;
}
