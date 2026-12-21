// Generated from packages/agent-core/adapters/codex.mjs in Trunks820/grow. Run npm run sync.
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyInfraError,
  modelArgs,
  probeExecutable,
  resolveExecutorCommand,
  runAdapterProcess,
  runBoundedCommand,
  versionFromProbe,
  writeDryRunReceipt,
  writeMissingExecutableResult,
  writeRunResult
} from './base.mjs';

function resolveCodexCommand(cfg, cwd) {
  const prefix = cfg.executable ? cfg.prefix_args || [] : [];
  return { ...resolveExecutorCommand(cfg.executable, 'codex', cwd), prefix, probeArgs: [...prefix, '--version'] };
}

function parseCodexJsonl(stdoutPath) {
  const result = { threadId: null, usage: null, threadStarted: false, turnEnded: false, turnFailed: false, errorEvents: [] };
  if (!fs.existsSync(stdoutPath)) return result;
  const lines = fs.readFileSync(stdoutPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj.thread_id && !result.threadId) result.threadId = obj.thread_id;
      if (obj.usage && typeof obj.usage === 'object') result.usage = obj.usage;
      if (obj.type === 'thread.started' && obj.thread_id) result.threadStarted = true;
      if (obj.type === 'turn.completed') {
        result.turnEnded = true;
        result.turnFailed = false;
      } else if (obj.type === 'turn.failed' || obj.type === 'error') {
        result.turnEnded = true;
        result.turnFailed = true;
        result.errorEvents.push(trimmed);
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return result;
}

/**
 * Thin driver for OpenAI Codex CLI (`codex exec`).
 * Zero-Custody: uses the user's already authenticated local Codex CLI;
 * never reads auth files or modifies ~/.codex/config.toml.
 */
export const codexAdapter = {
  kind: 'codex',
  resolveCommand: resolveCodexCommand,

  // The catalog behind Codex's own model picker, most recommended first. Reading it runs no model.
  async listModels(cfg = {}, opts = {}) {
    const command = resolveCodexCommand(cfg, opts.cwd);
    const res = await runBoundedCommand(command.cmd, [...command.prefix, 'debug', 'models'], {
      timeoutMs: opts.timeoutMs, cwd: opts.cwd, exactExecutable: true, maxOutputChars: 16 * 1024 * 1024
    });
    try {
      if (!res.ok) return null;
      const models = JSON.parse(res.stdout).models
        .filter((m) => m.visibility === 'list' && /^[\w][\w.:+-]{0,95}$/.test(m.slug))
        .sort((a, b) => a.priority - b.priority)
        .slice(0, 20);
      if (opts.withEfforts) return models.map(m => ({
        model: m.slug, levels: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map(l => l?.effort) : []
      }));
      return models.map(m => m.slug);
    } catch {
      return null;
    }
  },

  async probe(instanceId, cfg = {}, opts = {}) {
    const command = resolveCodexCommand(cfg, opts.cwd);
    const ver = await probeExecutable(command, opts);

    if (!ver.ok) {
      return {
        instance_id: instanceId,
        kind: 'codex',
        available: false,
        cli_version: null,
        auth_status: 'missing',
        account_hint: null,
        capabilities: { read_only: true, resume: true, jsonl: true, sandbox: 'codex-native' },
        latency_ms: ver.latencyMs,
        error: command.error ?? (ver.timedOut ? 'probe_timeout' : (ver.stderr || 'codex_cli_not_found').trim().slice(0, 200))
      };
    }

    const versionStr = versionFromProbe(ver);
    // Non-invasive check: ask codex login status if supported, never echo tokens
    const login = await runBoundedCommand(command.cmd, [...command.prefix, 'login', 'status'], {
      timeoutMs: opts.timeoutMs, cwd: opts.cwd, exactExecutable: true
    });
    const loginOut = `${login.stdout}\n${login.stderr}`.trim();
    let authStatus = 'configured_unverified';
    let accountHint = cfg.label || cfg.model || 'codex-cli';
    if (!login.timedOut && /not logged in|no credentials|unauthenticated|not authenticated/i.test(loginOut)) {
      authStatus = 'missing';
    } else if (login.ok && /^(?:logged in|authenticated)\b/im.test(loginOut)) {
      authStatus = 'verified_by_cli';
    }

    return {
      instance_id: instanceId,
      kind: 'codex',
      available: authStatus !== 'missing',
      cli_version: versionStr,
      auth_status: authStatus,
      account_hint: accountHint,
      capabilities: {
        read_only: true,
        resume: true,
        jsonl: true,
        sandbox: 'workspace-write|read-only'
      },
      latency_ms: ver.latencyMs + login.latencyMs,
      error: authStatus === 'missing' ? 'codex_not_logged_in' : null
    };
  },

  buildArgs(cfg, { repoDir, runDir, readOnly, resumeSessionId }, { cmd, prefix } = resolveCodexCommand(cfg, repoDir)) {
    const finalMdPath = path.join(runDir, 'final.md');
    // `codex exec resume` rejects --cd/--sandbox, so they must precede the subcommand.
    const args = [...prefix, 'exec', '--cd', repoDir, '--sandbox', readOnly ? 'read-only' : (cfg.sandbox || 'workspace-write')];
    if (resumeSessionId) {
      args.push('resume', resumeSessionId);
    }
    args.push('--json', '--output-last-message', finalMdPath);
    args.push(...modelArgs(cfg.model));
    if (cfg.reasoning_effort) {
      args.push('-c', `model_reasoning_effort="${cfg.reasoning_effort}"`);
    }
    if (Array.isArray(cfg.extra_args)) {
      args.push(...cfg.extra_args);
    }
    args.push('-'); // read prompt from stdin
    return { cmd, args, finalMdPath };
  },

  async dryRun({ instanceId, cfg, repoDir, runDir, taskFilePath, stage, readOnly, resumeSessionId, redactor }) {
    const command = resolveCodexCommand(cfg || {}, repoDir);
    const { cmd, args } = this.buildArgs(cfg || {}, { repoDir, runDir, readOnly, resumeSessionId }, command);
    return writeDryRunReceipt(
      runDir,
      {
        instance_id: instanceId,
        kind: 'codex',
        stage,
        read_only: Boolean(readOnly),
        executable: cmd ?? command.configured,
        args,
        task_file: taskFilePath,
        ...(command.error && { warnings: [command.error] })
      },
      redactor
    );
  },

  async run({ instanceId, cfg, repoDir, runDir, taskFilePath, stage, readOnly, resumeSessionId, timeoutSec, redactor, env, onSessionStarted,
    signal, resolvedCommand, executorVersion = null }) {
    const command = resolvedCommand ?? resolveCodexCommand(cfg || {}, repoDir);
    const details = { instance_id: instanceId, kind: 'codex', stage, read_only: Boolean(readOnly) };
    if (command.error) return writeMissingExecutableResult(runDir, details, command.error, redactor);
    const { cmd, args, finalMdPath } = this.buildArgs(cfg || {}, { repoDir, runDir, readOnly, resumeSessionId }, command);
    const stdinText = fs.readFileSync(taskFilePath, 'utf8');
    let startedThreadId = null;
    const proc = await runAdapterProcess({
      env,
      command: cmd,
      exactExecutable: true,
      args,
      cwd: repoDir,
      stdinText,
      runDir,
      timeoutSec: timeoutSec || cfg?.timeout_sec || 3600,
      redactor,
      signal,
      onStdoutLine: onSessionStarted && ((line) => {
        if (startedThreadId) return;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event?.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id) {
          startedThreadId = event.thread_id;
          onSessionStarted(startedThreadId);
        }
      })
    });

    const parsed = parseCodexJsonl(proc.stdoutPath);
    const errorContext = parsed.errorEvents.length ? `${proc.stdoutTail}\n${parsed.errorEvents.join('\n')}` : proc.stdoutTail;
    const infraError = classifyInfraError(proc.exitCode, errorContext, proc.stderrTail, proc.timedOut);
    const finalMd = fs.existsSync(finalMdPath) ? finalMdPath : null;
    // A Codex process terminated on Windows may return an exit code without a signal.
    const interrupted = proc.aborted || proc.signal || (proc.exitCode !== 0 && parsed.threadStarted && !parsed.turnEnded && !finalMd);
    const status = infraError ? 'infra_error' : interrupted ? 'interrupted' : (proc.exitCode === 0 && !parsed.turnFailed) ? 'completed' : 'failed';

    return writeRunResult(
      runDir,
      {
        ...details,
        executable_path: cmd,
        executor_version: executorVersion,
        status,
        exit_code: proc.exitCode,
        ...(proc.signal && { exit_signal: proc.signal }),
        elapsed_seconds: proc.elapsedSeconds,
        session_id: startedThreadId || parsed.threadId,
        usage: parsed.usage,
        final_md: finalMd,
        infra_error: infraError
      },
      redactor
    );
  }
};
