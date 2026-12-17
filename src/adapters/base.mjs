// Generated from packages/agent-core/adapters/base.mjs in Trunks820/grow. Run npm run sync.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { ensureDir, writeJsonAtomic } from '../io.mjs';
import { buildRedactor } from '../redact.mjs';
import { createLineDecoder, killProcessTree, resolveSpawnSpec } from '../cli.mjs';
export { killProcessTree, resolveSpawnSpec, resolveExecutable, resolveExecutorCommand, runBoundedCommand, probeExecutable, versionFromProbe } from '../cli.mjs';

/**
 * Shared utilities & Zero-Custody Guardrails for all thin executor drivers.
 *
 * Red lines enforced here:
 * 1. Zero Credential Custody: never read/copy/proxy credential files or cookies.
 * 2. No Secret Echo: stdout/stderr/result metadata are passed through redactor.
 * 3. Bounded Probe Timeouts: probes never hang the coordinator.
 * 4. Infra Failure Classification: quota (429), auth, timeout, and CLI crash
 *    are normalized so they NEVER consume code repair budgets.
 */

const QUOTA_ERROR_RE = /\b429\b|rate[_ -]?limit|quota[_ -]?exhausted|free-usage-exhausted|insufficient_quota|too many requests|usage[_ -]?limit|hit\s+(?:your|the)\s+(?:usage\s+)?limit|out\s+of\s+(?:extra\s+)?usage|credit\s+balance\s+is\s+too\s+low|billing\s+limit/i;
const AUTH_ERROR_RE = /\b401\b|\b403\b|unauthenticated|not logged in|auth(?:entication)? (?:failed|required|expired)|missing[_ -]?credential|invalid api key/i;
const CLI_CRASH_RE = /ENOENT|not recognized as an internal or external command|不是内部或外部命令|command not found|0xC0000142/i;
const PERMISSION_ERROR_RE = /permission[_ ]denied|\bEACCES\b|\bEPERM\b/i;
const TOOL_STATUS_RE = /^(?:provider_error|process_error|permission_denied)$/i;

// The executor tool reported an environment problem itself, or exited without handing back anything.
// Both are told apart from code failures only when the final reply has no completion note.
export const TOOL_REPORTED_ERROR = 'INFRA_TOOL_REPORTED';
export const TOOL_SILENT_EXIT = 'INFRA_NO_OUTPUT';
export const SOFT_INFRA_ERRORS = new Set([TOOL_REPORTED_ERROR, TOOL_SILENT_EXIT]);

// A registered model of "default" leaves the choice to the CLI, so no --model is passed.
export const DEFAULT_MODEL = 'default';
export function modelArgs(model) {
  return model && model !== DEFAULT_MODEL ? ['--model', model] : [];
}

const INFRA_ERROR_LABELS = {
  INFRA_TIMEOUT: '超时',
  INFRA_PERMISSION: '权限不足',
  INFRA_CHANGED: '工具发生变化',
  INFRA_VERSION: '工具版本不兼容',
  INFRA_AGENT: '未获得完整结果',
  ACP_QUOTA: '额度不足或被限流',
  ACP_TIMEOUT: 'ACP 超时',
  ACP_AUTH: 'ACP 工具需要登录',
  ACP_PERMISSION: 'ACP 请求额外权限',
  ACP_READ_ONLY: 'ACP 只读保障不足',
  ACP_CANCELLED: 'ACP 任务已取消',
  ACP_CONFIG: 'ACP 配置不匹配',
  ACP_PROTOCOL: 'ACP 协议异常',
  ACP_EXIT: 'ACP 工具提前退出',
  ACP_INCOMPLETE: 'ACP 未交回完整结果',
  INFRA_QUOTA: '额度用完或被限流',
  INFRA_AUTH: '登录或授权失效',
  INFRA_CLI_CRASH: '程序没能启动',
  INFRA_EXECUTABLE_NOT_FOUND: '找不到执行程序',
  [TOOL_REPORTED_ERROR]: '工具自己报了错',
  [TOOL_SILENT_EXIT]: '工具没交回任何说明'
};

export function infraErrorLabel(errorClass) {
  return INFRA_ERROR_LABELS[errorClass] ?? errorClass;
}

// Top-level status lines a wrapper CLI prints about itself, e.g. {"status":"provider_error","provider_errors":["permission_denied"]}.
function toolStatusReports(stdoutText) {
  const reports = [];
  for (const line of String(stdoutText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const errors = Array.isArray(obj?.provider_errors) ? obj.provider_errors.filter((item) => typeof item === 'string') : [];
    if ((typeof obj?.status === 'string' && TOOL_STATUS_RE.test(obj.status)) || errors.length) {
      const details = ['message', 'error', 'detail', 'reason'].filter((key) => typeof obj[key] === 'string' && obj[key].trim())
        .map((key) => `${key}: ${obj[key].trim().slice(0, 300)}`);
      reports.push({ status: typeof obj.status === 'string' ? obj.status : null, errors, details, exit_code: obj.exit_code ?? null });
    }
  }
  return reports;
}

/**
 * Quote what the tool itself said about the failure, so a human sees its own words.
 */
export function describeToolFailure(stdoutText, stderrText, exitCode) {
  const reports = [...toolStatusReports(stdoutText), ...toolStatusReports(stderrText)];
  // The status line that says the most, and any permission error line even when a stack trace follows it.
  const report = reports.findLast((entry) => entry.details.length || entry.errors.length) ?? reports.at(-1);
  const permission = String(stderrText || '').split(/\r?\n/).map((line) => line.trim()).filter((line) => PERMISSION_ERROR_RE.test(line)).slice(0, 3);
  if (report || permission.length) {
    const status = report ? [report.status && `status: ${report.status}`, report.errors.length && `provider_errors: ${report.errors.join(', ')}`, ...report.details] : [];
    return [...status, ...permission].filter(Boolean).join('；').slice(0, 600);
  }
  const lines = `${extractCliErrorText(stdoutText)}\n${stderrText || ''}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length) return lines.slice(-3).join(' / ').slice(0, 600);
  return `工具没交回任何说明，退出码 ${exitCode ?? '无'}`;
}

// The tool reported a problem itself: a structured error event or status line on either stream, or a
// permission error on stderr. Callers use it only when the run handed back no completion note.
export function reportsToolProblem(stdoutText, stderrText) {
  return hasCliFailureEvent(stdoutText) || toolStatusReports(stdoutText).length > 0
    || toolStatusReports(stderrText).length > 0 || PERMISSION_ERROR_RE.test(String(stderrText || ''));
}

// Events a coding CLI prints about its own run failing, such as Codex error or turn.failed and a Claude
// error result. Test reporter events such as test:fail are not the tool's.
function hasCliFailureEvent(stdoutText) {
  return String(stdoutText || '').split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return false;
    try {
      const obj = JSON.parse(trimmed);
      return obj?.type === 'error' || obj?.type === 'turn.failed' || obj?.is_error === true
        || (typeof obj?.subtype === 'string' && obj.subtype.startsWith('error'));
    } catch {
      return false;
    }
  });
}

export function classifyInfraError(exitCode, stdoutText, stderrText, timedOut) {
  if (timedOut) return 'INFRA_TIMEOUT';
  // On exit 0, inspect ONLY structured CLI error events (e.g. Claude is_error / Codex turn.failed)
  // so model or tool text mentioning 429/401/403 never masquerades as an infra failure.
  if (exitCode === 0) {
    const jsonErrors = extractJsonCliErrorEvents(stdoutText);
    if (jsonErrors && QUOTA_ERROR_RE.test(jsonErrors)) return 'INFRA_QUOTA';
    if (jsonErrors && AUTH_ERROR_RE.test(jsonErrors)) return 'INFRA_AUTH';
    return toolStatusReports(stdoutText).length ? TOOL_REPORTED_ERROR : null;
  }
  const combined = `${extractCliErrorText(stdoutText)}\n${stderrText || ''}`;
  if (QUOTA_ERROR_RE.test(combined)) {
    return 'INFRA_QUOTA';
  }
  if (AUTH_ERROR_RE.test(combined)) {
    return 'INFRA_AUTH';
  }
  if (exitCode !== 0 && CLI_CRASH_RE.test(combined)) {
    return 'INFRA_CLI_CRASH';
  }
  if (toolStatusReports(stdoutText).length || toolStatusReports(stderrText).length || PERMISSION_ERROR_RE.test(combined)) {
    return TOOL_REPORTED_ERROR;
  }
  return null;
}

/**
 * Extract only structured JSON error events emitted by a CLI itself.
 */
export function extractJsonCliErrorEvents(stdoutText) {
  const kept = [];
  const lines = String(stdoutText || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (/error|fail/i.test(`${obj.type || ''} ${obj.subtype || ''}`) || obj.error || obj.is_error === true) {
        kept.push(trimmed);
      }
    } catch {
      // ignore partial JSON lines
    }
  }
  return kept.join('\n');
}

/**
 * Keep only the stdout parts a CLI emits about its own failure: plain-text lines and
 * JSON events typed as errors. Assistant messages and tool results are dropped, so code
 * the executor read or wrote cannot masquerade as a quota/auth failure.
 */
export function extractCliErrorText(stdoutText) {
  const kept = [];
  const lines = String(stdoutText || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('{')) {
      // The first line of a truncated tail is usually the end of a JSON event.
      if (i === 0 && trimmed.endsWith('}')) continue;
      kept.push(trimmed);
      continue;
    }
    try {
      const obj = JSON.parse(trimmed);
      if (/error|fail/i.test(`${obj.type || ''} ${obj.subtype || ''}`) || obj.error || obj.is_error === true) {
        kept.push(trimmed);
      }
    } catch {
      // ignore partial JSON lines
    }
  }
  return kept.join('\n');
}

export const EXECUTABLE_NOT_FOUND = 'INFRA_EXECUTABLE_NOT_FOUND';

/**
 * Execute a CLI adapter process, streaming redacted output directly to runDir logs.
 */
export async function runAdapterProcess({
  command, args, cwd, stdinText, runDir, timeoutSec = 3600, shell = false, redactor, env, outputEncoding = 'utf-8',
  onStdoutLine, onPid, signal: abortSignal, exactExecutable = false
}) {
  const safeRedactor = redactor || buildRedactor();
  const stdoutDecoder = createLineDecoder(outputEncoding);
  const stderrDecoder = createLineDecoder(outputEncoding);
  ensureDir(runDir);
  const stdoutPath = path.join(runDir, 'stdout.log');
  const stderrPath = path.join(runDir, 'stderr.log');
  const startedAt = Date.now();
  const { spawnCommand, spawnArgs, shell: resolvedShell, windowsVerbatimArguments } = resolveSpawnSpec(
    command, args, Boolean(shell), exactExecutable
  );

  const outStream = fs.createWriteStream(stdoutPath, { encoding: 'utf8' });
  const errStream = fs.createWriteStream(stderrPath, { encoding: 'utf8' });
  const logsFinished = Promise.all([finished(outStream), finished(errStream)]);
  const processFinished = new Promise((resolve, reject) => {
    let stdoutTail = '';
    let stderrTail = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer;
    let killGuardTimer;
    let child;
    let callbackError;

    const emitLine = (safeLine) => {
      if (!onStdoutLine || callbackError) return;
      try {
        onStdoutLine(safeLine.replace(/\r?\n$/, ''));
      } catch (error) {
        callbackError = error;
        killProcessTree(child);
      }
    };

    const writeOutLine = (rawLine) => {
      const safeLine = safeRedactor.redactString(rawLine);
      outStream.write(safeLine);
      stdoutTail = (stdoutTail + safeLine).slice(-16384);
      emitLine(safeLine);
    };

    const writeErrLine = (rawLine) => {
      const safeLine = safeRedactor.redactString(rawLine);
      errStream.write(safeLine);
      stderrTail = (stderrTail + safeLine).slice(-16384);
    };

    const cleanupListeners = () => {
      clearTimeout(timer);
      clearTimeout(killGuardTimer);
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
    };

    const finish = (code, signal, error = '') => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      for (const line of stdoutDecoder.flush()) writeOutLine(line);
      for (const line of stderrDecoder.flush()) writeErrLine(line);
      if (error) writeErrLine(error);
      outStream.end();
      errStream.end();
      if (callbackError) {
        reject(callbackError);
        return;
      }
      resolve({
        exitCode: code ?? -1,
        signal,
        timedOut,
        aborted,
        elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
        stdoutPath,
        stderrPath,
        stdoutTail: safeRedactor.redactString(stdoutTail.slice(-16384)),
        stderrTail: safeRedactor.redactString(stderrTail.slice(-16384))
      });
    };

    const terminate = (reason) => {
      if (settled) return;
      if (reason === 'timeout') timedOut = true;
      if (reason === 'abort') aborted = true;
      killProcessTree(child);
      clearTimeout(killGuardTimer);
      killGuardTimer = setTimeout(() => {
        if (settled) return;
        try {
          child?.stdin?.destroy();
          child?.stdout?.destroy();
          child?.stderr?.destroy();
          child?.unref?.();
        } catch {
          // ignore
        }
        finish(-1, 'SIGKILL');
      }, 2000);
      killGuardTimer.unref();
    };

    const onAbort = () => terminate('abort');

    if (abortSignal?.aborted) {
      aborted = true;
      finish(-1, 'SIGKILL');
      return;
    }

    try {
      child = spawn(spawnCommand, spawnArgs, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        shell: resolvedShell,
        windowsHide: true,
        windowsVerbatimArguments,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      finish(-1, null, String(err.message || err));
      return;
    }

    if (onPid && child.pid) {
      try {
        onPid(child.pid);
      } catch {
        // ignore observer failure
      }
    }

    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => terminate('timeout'), timeoutSec * 1000);

    child.stdout.on('data', (chunk) => {
      for (const line of stdoutDecoder.push(chunk)) writeOutLine(line);
    });
    child.stderr.on('data', (chunk) => {
      for (const line of stderrDecoder.push(chunk)) writeErrLine(line);
    });

    child.on('error', (err) => finish(-1, null, '\n' + (err.message || err)));
    child.on('close', (code, signal) => finish(code, signal));

    if (stdinText) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
  const [result] = await Promise.all([processFinished, logsFinished]);
  return result;
}

export function writeDryRunReceipt(runDir, payload, redactor) {
  ensureDir(runDir);
  const safe = (redactor || buildRedactor()).redactValue({
    status: 'dry_run',
    generated_at: new Date().toISOString(),
    ...payload
  });
  writeJsonAtomic(path.join(runDir, 'dry-run.json'), safe);
  return safe;
}

export function writeFinalMarkdown(runDir, markdown, redactor) {
  const finalMd = path.join(runDir, 'final.md');
  fs.writeFileSync(finalMd, (redactor || buildRedactor()).redactString(markdown), 'utf8');
  return finalMd;
}

export function writeRunResult(runDir, payload, redactor) {
  ensureDir(runDir);
  const safe = (redactor || buildRedactor()).redactValue({
    recorded_at: new Date().toISOString(),
    ...payload
  });
  writeJsonAtomic(path.join(runDir, 'result.json'), safe);
  return safe;
}

export function writeMissingExecutableResult(runDir, details, summary, redactor) {
  return writeRunResult(runDir, {
    ...details,
    status: 'infra_error',
    infra_error: EXECUTABLE_NOT_FOUND,
    summary,
    executable_path: null,
    executor_version: null,
    exit_code: null,
    elapsed_seconds: 0,
    session_id: null,
    usage: null,
    final_md: null
  }, redactor);
}
