// Generated from packages/agent-core/adapters/auto.mjs in Trunks820/grow. Run npm run sync.
import fs from 'node:fs';
import { reportedUsage, dshUsage } from './usage.mjs';
import { agentInfo, runAgent } from '../run-agent.mjs';
import { writeDryRunReceipt, writeFinalMarkdown, writeRunResult } from './base.mjs';

function resolveCommand(cfg, cwd) {
  if (['args', 'extra_args', 'prefix_args', 'probe_args', 'executable', 'env', 'shell', 'read_only_args']
      .some(key => Object.hasOwn(cfg, key))) return { error: '自动选择工具不接受项目提供的命令或参数。' };
  const info = agentInfo(cfg.agent, cwd);
  if (!info) return { error: '未找到所选工具，请重新检测。' };
  if (['codex','claude'].includes(info.tool)) return { error: '请按名称选择 Codex 或 Claude Code。' };
  if (cfg.agent_fingerprint && cfg.agent_fingerprint !== info.fingerprint)
    return { error: '工具已更新或移动，请重新选择。' };
  return { cmd: info.exe, stamp: info.fingerprint, review: info.review, resumable: info.resume ?? true };
}

const failures = {
  cli_auth: 'INFRA_AUTH', cli_quota: 'INFRA_QUOTA', cli_timeout: 'INFRA_TIMEOUT',
  cli_permission: 'INFRA_PERMISSION', cli_changed: 'INFRA_CHANGED', cli_version: 'INFRA_VERSION',
  ACP_RESUME: 'ACP_RESUME', cli_resume: 'INFRA_RESUME'
};

export const autoAdapter = {
  kind: 'auto',
  resolveCommand,
  async probe(instanceId, cfg, { cwd } = {}) {
    const route = resolveCommand(cfg, cwd);
    return { instance_id: instanceId, kind: 'auto', agent: cfg.agent, available: !!route.cmd,
      auth_status: 'unknown', cli_version: null, check_on_use: true, error: route.error ?? null,
      capabilities: { read_only: !!route.review, resume: !!route.resumable, sandbox: 'agent' } };
  },
  async dryRun({ cfg, instanceId, stage, readOnly, repoDir, runDir, taskFilePath, resumeSessionId, redactor }) {
    const route = resolveCommand(cfg, repoDir);
    if (route.error || readOnly && !route.review) throw Error(route.error ?? '未授权该工具审查代码。');
    return writeDryRunReceipt(runDir, { instance_id: instanceId, kind: 'auto', stage, agent: cfg.agent,
      read_only: readOnly, model: cfg.model ?? 'default', task_file: taskFilePath, resume_requested: !!resumeSessionId }, redactor);
  },
  async run({ cfg, instanceId, stage, readOnly, repoDir, runDir, taskFilePath, resumeSessionId,
    redactor, env, signal, resolvedCommand, onSessionStarted, timeoutSec }) {
    const route = resolveCommand(cfg, repoDir);
    const start = Date.now();
    let session = null;
    let usage = null;
    let transport;
    const receipt = data => writeRunResult(runDir, {
      instance_id: instanceId, kind: 'auto', agent: cfg.agent, stage, read_only: readOnly,
      executable_path: route.cmd, elapsed_seconds: (Date.now() - start) / 1000, session_id: session,
      final_md: null, executor_version: null, usage, transport, ...data
    }, redactor);
    if (route.error || resolvedCommand?.stamp !== route.stamp || readOnly && !route.review)
      return receipt({ status: 'infra_error', exit_code: -1, infra_error: 'INFRA_CHANGED',
        summary: route.error ?? '工具已变更或没有只读授权。' });
    const previous = /^(acp|native):(.+)$/.exec(resumeSessionId || '');
    if (resumeSessionId && !previous) throw Error('无法核对上次的工具会话。');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      const answer = await runAgent({
        tool: cfg.agent, role: readOnly ? 'review' : 'implement', fingerprint: route.stamp,
        root: repoDir, cwd: repoDir, runDir, model: cfg.model, effort: cfg.reasoning_effort,
        prompt: fs.readFileSync(taskFilePath, 'utf8'), signal: controller.signal, env,
        timeoutMs: (timeoutSec || cfg.timeout_sec || 3600) * 1000,
        transport: previous?.[1], resumeSessionId: previous?.[2],
        onUsage(raw, events, id) {
          transport = events ? 'native' : 'acp';
          if (events && id) session = 'native:' + id;
          usage = events && cfg.agent === 'dsh' ? dshUsage(events) : reportedUsage(raw);
        },
        onSessionStarted(id) { session = 'acp:' + id; onSessionStarted?.(session); }
      });
      if (answer.sessionId) session = answer.transport + ':' + answer.sessionId;
      if (answer.transport === 'acp' && !answer.resume) session = null;
      return receipt({ status: 'completed', exit_code: 0, executor_version: answer.version,
        final_md: writeFinalMarkdown(runDir, answer.text, redactor), infra_error: null, transport: answer.transport });
    } catch (e) {
      if (controller.signal.aborted || e.code === 'ACP_CANCELLED')
        return receipt({ status: 'interrupted', exit_code: -1, infra_error: null, summary: '派单已取消，未自动重派。' });
      return receipt({ status: 'infra_error', exit_code: -1, infra_error: failures[e.code] ?? e.agentCode ?? 'INFRA_AGENT',
        summary: e.reviewMessage ?? (e.code === 'ACP_RESUME' ? '会话无法恢复，请核对改动后用 --fresh。' : '工具没有返回完整结果，未自动重派。') });
    } finally {
      signal?.removeEventListener('abort', cancel);
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    }
  }
};
