// Generated from packages/agent-core/adapters/acp.mjs in Trunks820/grow. Run npm run sync.
import fs from 'node:fs';
import { reportedUsage } from './usage.mjs';
import { runAcp } from '../acp.mjs';
import { readRegistration } from '../registry.mjs';
import { writeDryRunReceipt, writeFinalMarkdown, writeRunResult, writeMissingExecutableResult } from './base.mjs';

function resolveCommand(cfg) {
  try {
    if (['executable', 'args', 'extra_args', 'env', 'shell', 'prefix_args', 'read_only_args'].some(key => Object.hasOwn(cfg, key))) {
      throw Error('ACP 的启动路径和参数必须由本机登记，项目只能引用 agent ID。');
    }
    const registration = readRegistration(cfg.agent);
    if (!registration.acp) throw Error('已登记位置，但没有启用 ACP。');
    if (cfg.registration_stamp && registration.stamp !== cfg.registration_stamp) throw Error('本机 ACP 登记已变化，请重新选择。');
    return registration;
  } catch (e) { return { cmd: null, error: e.message }; }
}

export const acpAdapter = {
  kind: 'acp',
  resolveCommand,
  async probe(instanceId, cfg, { cwd = process.cwd(), timeoutMs } = {}) {
    const route = resolveCommand(cfg);
    const details = { instance_id: instanceId, kind: 'acp', auth_status: 'unknown', cli_version: null,
      capabilities: { read_only: false, resume: false, jsonl: true, sandbox: 'agent' } };
    if (route.error) return { ...details, available: false, error: route.error };
    const start = Date.now();
    try {
      const { version, resume } = await runAcp(route, { cwd, initializeOnly: true, timeoutMs });
      return { ...details, available: true, cli_version: version, latency_ms: Date.now() - start,
        capabilities: { ...details.capabilities, resume: Boolean(resume), read_only: route.review } };
    } catch (e) { return { ...details, available: false, error: e.code || 'ACP_FAILED' }; }
  },
  async dryRun({ cfg, instanceId, stage, readOnly, runDir, taskFilePath, resumeSessionId, redactor }) {
    const route = resolveCommand(cfg);
    if (route.error || readOnly && !route.review) throw Error(route.error ?? '未授权 ACP 只读审查。');
    return writeDryRunReceipt(runDir, {
      instance_id: instanceId, kind: 'acp', agent: route.id, stage, read_only: readOnly, executable: route.cmd,
      task_file: taskFilePath, model: cfg.model || 'default', effort: cfg.reasoning_effort ?? null,
      resume_requested: Boolean(resumeSessionId)
    }, redactor);
  },
  async run({ cfg, instanceId, stage, readOnly, repoDir, runDir, taskFilePath, timeoutSec, signal, env, redactor,
    resumeSessionId, onSessionStarted, resolvedCommand }) {
    const details = { instance_id: instanceId, kind: 'acp', stage, read_only: Boolean(readOnly) };
    const route = resolveCommand(cfg);
    if (route.error) return writeMissingExecutableResult(runDir, details, route.error, redactor);
    const start = Date.now();
    let id = null;
    let usage = null;
    const receipt = data => writeRunResult(runDir, {
      ...details, executable_path: route.cmd, elapsed_seconds: (Date.now() - start) / 1000, session_id: id,
      executor_version: null, final_md: null, usage, ...data
    }, redactor);
    if ((resolvedCommand && resolvedCommand.stamp !== route.stamp) || (readOnly && !route.review)) {
      return receipt({ status: 'infra_error', exit_code: -1, infra_error: 'ACP_CONFIG', summary: '登记已变化或没有只读授权。' });
    }
    try {
      const result = await runAcp(route, {
        cwd: repoDir, env, signal, resumeSessionId, readOnly, model: cfg.model, effort: cfg.reasoning_effort,
        timeoutMs: (timeoutSec || cfg.timeout_sec || 3600) * 1000,
        prompt: fs.readFileSync(taskFilePath, 'utf8'),
        onUsage(raw) { usage = reportedUsage(raw); },
        onSessionStarted(session) { id = session; onSessionStarted?.(session); }
      });
      return receipt({ status: 'completed', exit_code: 0, executor_version: result.version,
        final_md: writeFinalMarkdown(runDir, result.text, redactor), infra_error: null });
    } catch (err) {
      const code = err.code?.startsWith('ACP_') ? err.code : 'ACP_FAILED';
      return receipt({ status: code === 'ACP_CANCELLED' ? 'interrupted' : 'infra_error', exit_code: -1,
        infra_error: code === 'ACP_CANCELLED' ? null : code, summary: code === 'ACP_FAILED' ? '本机 ACP 调用失败。' : err.message });
    }
  }
};
