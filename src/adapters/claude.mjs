// Generated from packages/agent-core/adapters/claude.mjs in Trunks820/grow. Run npm run sync.
import fs from 'node:fs';
import {
  classifyInfraError,
  modelArgs,
  probeExecutable,
  resolveExecutorCommand,
  runAdapterProcess,
  runBoundedCommand,
  versionFromProbe,
  writeDryRunReceipt,
  writeFinalMarkdown,
  writeMissingExecutableResult,
  writeRunResult
} from './base.mjs';

function resolveClaudeCommand(cfg, cwd) {
  const prefix = cfg.executable ? cfg.prefix_args || [] : [];
  return { ...resolveExecutorCommand(cfg.executable, 'claude', cwd), prefix, probeArgs: [...prefix, '--version'] };
}

function parseClaudeJson(stdoutPath) {
  if (!fs.existsSync(stdoutPath)) {
    return { sessionId: null, usage: null, finalText: null, isError: false, resultSeen: false, errorEvents: [] };
  }
  const raw = fs.readFileSync(stdoutPath, 'utf8').trim();
  let sessionId = null;
  let usage = null;
  let finalText = null;
  let isError = false;
  let resultSeen = false;
  const errorEvents = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj.session_id) sessionId = obj.session_id;
      if (obj.usage) usage = obj.usage;
      if (obj.type === 'result') {
        resultSeen = true;
        if (typeof obj.result === 'string') finalText = obj.result;
        if (obj.is_error === true || /^error/i.test(String(obj.subtype || ''))) {
          isError = true;
          errorEvents.push(trimmed);
        } else {
          isError = false;
        }
      } else if (obj.is_error === true || /^error|error$/i.test(String(obj.type || '')) || obj.error) {
        isError = true;
        errorEvents.push(trimmed);
      }
    } catch {
      // ignore non-JSON
    }
  }
  return { sessionId, usage, finalText, isError, resultSeen, errorEvents };
}

function parseClaudeAuthStatus(auth) {
  if (auth.timedOut) return 'configured_unverified';
  const stdout = String(auth.stdout || '').trim();
  if (stdout.startsWith('{')) {
    try {
      const parsed = JSON.parse(stdout);
      if (typeof parsed?.loggedIn === 'boolean') {
        if (!parsed.loggedIn) return 'missing';
        return auth.ok ? 'verified_by_cli' : 'configured_unverified';
      }
    } catch {
      // fall through to text heuristics
    }
  }
  const combined = `${stdout}\n${auth.stderr || ''}`.trim();
  if (/not logged in|unauthenticated|not authenticated|missing credentials/i.test(combined)) {
    return 'missing';
  }
  if (auth.ok && /^(?:logged in|authenticated)\b/im.test(combined)) {
    return 'verified_by_cli';
  }
  return 'configured_unverified';
}

/**
 * Thin driver for Claude Code CLI (`claude -p`).
 * Zero-Custody: relies strictly on user's local authenticated Claude CLI.
 */
export const claudeAdapter = {
  kind: 'claude',
  resolveCommand: resolveClaudeCommand,

  // Claude Code has no model listing; these aliases name the newest model of each family.
  async listModels() {
    return ['fable', 'opus', 'sonnet', 'haiku'];
  },

  async probe(instanceId, cfg = {}, opts = {}) {
    const command = resolveClaudeCommand(cfg, opts.cwd);
    const ver = await probeExecutable(command, opts);

    if (!ver.ok) {
      return {
        instance_id: instanceId,
        kind: 'claude',
        available: false,
        cli_version: null,
        auth_status: 'missing',
        account_hint: null,
        capabilities: { read_only: true, resume: true, jsonl: true, sandbox: 'permission-mode' },
        latency_ms: ver.latencyMs,
        error: command.error ?? (ver.timedOut ? 'probe_timeout' : (ver.stderr || 'claude_cli_not_found').trim().slice(0, 200))
      };
    }

    // Non-invasive check: ask `claude auth status` if supported, never echo email/org/paths
    const auth = await runBoundedCommand(command.cmd, [...command.prefix, 'auth', 'status'], {
      timeoutMs: opts.timeoutMs, cwd: opts.cwd, exactExecutable: true
    });
    const authStatus = parseClaudeAuthStatus(auth);

    return {
      instance_id: instanceId,
      kind: 'claude',
      available: authStatus !== 'missing',
      cli_version: versionFromProbe(ver),
      auth_status: authStatus,
      account_hint: cfg.label || cfg.model || 'claude-cli',
      capabilities: {
        read_only: true,
        resume: true,
        jsonl: true,
        sandbox: 'plan|acceptEdits'
      },
      latency_ms: ver.latencyMs + auth.latencyMs,
      error: authStatus === 'missing' ? 'claude_not_logged_in' : null
    };
  },

  buildArgs(cfg, { readOnly, resumeSessionId }, { cmd, prefix } = resolveClaudeCommand(cfg)) {
    // Claude Code requires --verbose when combining -p (--print) with --output-format stream-json.
    const args = [...prefix, '-p', '--verbose', '--output-format', 'stream-json'];
    if (readOnly) {
      args.push('--permission-mode', 'plan');
    } else if (cfg.permission_mode) {
      args.push('--permission-mode', cfg.permission_mode);
    }
    args.push(...modelArgs(cfg.model));
    if (cfg.reasoning_effort_by_stage && cfg.reasoning_effort) args.push('--effort', cfg.reasoning_effort);
    if (resumeSessionId) args.push('--resume', resumeSessionId);
    if (Array.isArray(cfg.extra_args)) args.push(...cfg.extra_args);
    return { cmd, args };
  },

  async dryRun({ instanceId, cfg, repoDir, runDir, taskFilePath, stage, readOnly, resumeSessionId, redactor }) {
    const command = resolveClaudeCommand(cfg || {}, repoDir);
    const { cmd, args } = this.buildArgs(cfg || {}, { readOnly, resumeSessionId }, command);
    return writeDryRunReceipt(
      runDir,
      {
        instance_id: instanceId,
        kind: 'claude',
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

  async run({ instanceId, cfg, repoDir, runDir, taskFilePath, stage, readOnly, resumeSessionId, timeoutSec, redactor, env,
    onSessionStarted, signal, resolvedCommand, executorVersion = null }) {
    const command = resolvedCommand ?? resolveClaudeCommand(cfg || {}, repoDir);
    const details = { instance_id: instanceId, kind: 'claude', stage, read_only: Boolean(readOnly) };
    if (command.error) return writeMissingExecutableResult(runDir, details, command.error, redactor);
    const { cmd, args } = this.buildArgs(cfg || {}, { readOnly, resumeSessionId }, command);
    const stdinText = fs.readFileSync(taskFilePath, 'utf8');
    let startedSessionId = null;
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
        if (startedSessionId) return;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (typeof event?.session_id === 'string' && event.session_id) {
          startedSessionId = event.session_id;
          onSessionStarted(startedSessionId);
        }
      })
    });

    const parsed = parseClaudeJson(proc.stdoutPath);
    const errorContext = parsed.errorEvents.length ? `${proc.stdoutTail}\n${parsed.errorEvents.join('\n')}` : proc.stdoutTail;
    const infraError = classifyInfraError(proc.exitCode, errorContext, proc.stderrTail, proc.timedOut);
    const finalMd = parsed.finalText === null ? null : writeFinalMarkdown(runDir, parsed.finalText, redactor);
    const sessionId = startedSessionId || parsed.sessionId;
    const interrupted = proc.aborted || proc.signal || (proc.exitCode !== 0 && Boolean(sessionId) && !parsed.resultSeen && !finalMd);
    const status = infraError ? 'infra_error' : interrupted ? 'interrupted' : (proc.exitCode === 0 && !parsed.isError) ? 'completed' : 'failed';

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
        session_id: sessionId,
        usage: parsed.usage,
        final_md: finalMd,
        infra_error: infraError
      },
      redactor
    );
  }
};
