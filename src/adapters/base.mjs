import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { ensureDir, writeJsonAtomic } from '../state.mjs';
import { buildRedactor } from '../redact.mjs';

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

function createLineDecoder(outputEncoding = 'utf-8') {
  const normalized = String(outputEncoding || 'utf-8').toLowerCase();
  const adaptiveGbk = process.platform === 'win32' && (normalized === 'utf-8' || normalized === 'utf8');
  const primary = new TextDecoder(outputEncoding, { ignoreBOM: true });

  if (!adaptiveGbk) {
    let partial = '';
    const MAX_LINE_CHARS = 512 * 1024;
    const splitLines = (text) => {
      if (!text) return [];
      partial += text;
      const lines = [];
      let offset = 0;
      while (offset < partial.length) {
        const nl = partial.indexOf('\n', offset);
        if (nl === -1) break;
        lines.push(partial.slice(offset, nl + 1));
        offset = nl + 1;
      }
      partial = offset > 0 ? partial.slice(offset) : partial;
      if (partial.length > MAX_LINE_CHARS) {
        lines.push(partial);
        partial = '';
      }
      return lines;
    };
    return {
      push(chunk) {
        return splitLines(primary.decode(chunk, { stream: true }));
      },
      flush() {
        const lines = splitLines(primary.decode());
        if (partial) {
          lines.push(partial);
          partial = '';
        }
        return lines;
      }
    };
  }

  const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let gbkFallback = null;
  try {
    gbkFallback = new TextDecoder('gbk', { ignoreBOM: true });
  } catch {
    gbkFallback = null;
  }
  let pending = Buffer.alloc(0);
  const MAX_LINE_BYTES = 1024 * 1024;

  const decodeBuf = (buf) => {
    if (!buf.length) return '';
    if (gbkFallback) {
      try {
        return utf8Fatal.decode(buf);
      } catch {
        return gbkFallback.decode(buf);
      }
    }
    return primary.decode(buf);
  };

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!buf.length) return [];
      pending = pending.length ? Buffer.concat([pending, buf]) : buf;
      const lines = [];
      let offset = 0;
      while (offset < pending.length) {
        const nl = pending.indexOf(0x0a, offset);
        if (nl === -1) break;
        lines.push(decodeBuf(pending.subarray(offset, nl + 1)));
        offset = nl + 1;
      }
      pending = offset > 0 ? pending.subarray(offset) : pending;
      if (pending.length > MAX_LINE_BYTES) {
        lines.push(decodeBuf(pending));
        pending = Buffer.alloc(0);
      }
      return lines;
    },
    flush() {
      if (!pending.length) return [];
      const text = decodeBuf(pending);
      pending = Buffer.alloc(0);
      return text ? [text] : [];
    }
  };
}

/**
 * Terminate a spawned process and all of its descendants (critical on Windows where
 * .cmd shims run under cmd.exe and child.kill only kills cmd.exe).
 */
export function killProcessTree(child) {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    const fallbackKill = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    };
    try {
      const taskkill = process.env.SystemRoot
        ? path.join(process.env.SystemRoot, 'System32', 'taskkill.exe')
        : 'taskkill.exe';
      // Run taskkill BEFORE touching the parent PID so cmd.exe stays alive while
      // taskkill walks and terminates every descendant process.
      const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', fallbackKill);
      killer.on('close', (code) => {
        if (code !== 0) fallbackKill();
      });
      killer.unref();
    } catch {
      fallbackKill();
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  const forceTimer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, 1500);
  forceTimer.unref();
}

export const EXECUTABLE_NOT_FOUND = 'INFRA_EXECUTABLE_NOT_FOUND';

const WINDOWS_COMMAND_EXTENSIONS = ['.exe', '.com', '.cmd', '.bat'];
const versionOrder = new Intl.Collator('en', { numeric: true });

function isFile(file) {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

function readDirectory(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function resolveExecutable(executable, cwd = process.cwd()) {
  if (!executable.includes('*')) return { path: executable, pattern: executable, candidates: [executable] };

  const { root } = path.parse(executable);
  const segments = executable.slice(root.length).split(process.platform === 'win32' ? /[\\/]+/ : /\/+/).filter(Boolean);
  let matches = [{ file: path.resolve(cwd, root), versions: [] }];
  for (const segment of segments) {
    if (!segment.includes('*')) {
      matches = matches.map(({ file, versions }) => ({ file: path.join(file, segment), versions }));
      continue;
    }

    const parts = segment.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const matcher = new RegExp(`^${parts.join('(.*)')}$`, process.platform === 'win32' ? 'is' : 's');
    matches = matches.flatMap(({ file, versions }) => readDirectory(file).flatMap((name) => {
      const match = matcher.exec(name);
      return match ? [{ file: path.join(file, name), versions: [...versions, ...match.slice(1)] }] : [];
    }));
  }

  const candidates = matches.filter(({ file }) => isFile(file)).sort((a, b) => {
    for (let i = 0; i < a.versions.length; i++) {
      const order = versionOrder.compare(b.versions[i], a.versions[i]);
      if (order) return order;
    }
    if (a.file === b.file) return 0;
    return a.file < b.file ? -1 : 1;
  }).map(({ file }) => file);
  return { path: candidates[0] ?? null, pattern: executable, candidates };
}

function hasCommandExtension(file) {
  return WINDOWS_COMMAND_EXTENSIONS.includes(path.extname(file).toLowerCase());
}

function findPathExecutable(command, cwd, searchDirs) {
  const windows = process.platform === 'win32';
  const dirs = searchDirs ?? (process.env.PATH ?? (windows ? '' : '/usr/bin:/bin')).split(path.delimiter);
  const extensions = windows && !hasCommandExtension(command) ? WINDOWS_COMMAND_EXTENSIONS : [''];
  for (const entry of dirs) {
    // cmd.exe accepts PATH entries wrapped in quotes.
    const dir = windows ? entry.replace(/^"(.*)"$/, '$1') : entry;
    for (const ext of extensions) {
      const candidate = path.resolve(cwd, dir, command + ext);
      if (!isFile(candidate)) continue;
      if (!windows) {
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
        } catch {
          continue;
        }
      }
      return candidate;
    }
  }
  return null;
}

function isCommandName(executable) {
  return !executable.includes('*') && path.basename(executable) === executable;
}

function resolveConfiguredPath(executable, cwd) {
  // A Windows path without * or a command extension tries .exe/.com/.cmd/.bat first, then the file as written.
  // Globs match as written so version ranking stays the same.
  const extensions = process.platform === 'win32' && !executable.includes('*') && !hasCommandExtension(executable)
    ? [...WINDOWS_COMMAND_EXTENSIONS, '']
    : [''];
  for (const ext of extensions) {
    const resolved = resolveExecutable(executable + ext, cwd).path;
    const absolute = resolved && path.resolve(cwd, resolved);
    if (absolute && isFile(absolute)) return absolute;
  }
  return null;
}

export function resolveExecutorCommand(executable, fallback, cwd = process.cwd()) {
  // A bare name is looked up on PATH like a shell command. A path never falls back to PATH.
  const configured = executable === undefined ? fallback : executable;
  const valid = typeof configured === 'string' && configured.length > 0;
  const commandName = valid && isCommandName(configured);
  const cmd = !valid ? null
    : commandName ? findPathExecutable(configured, cwd) : resolveConfiguredPath(configured, cwd);

  const displayPath = configured === '' ? '""' : configured ?? '（未配置）';
  const reason = commandName ? 'PATH 里没有这个命令' : '没有匹配的文件';
  const error = cmd ? null
    : `找不到执行程序：配置的是 ${displayPath}，${reason}。请检查安装或改 config.json 的 executable`;
  return { cmd, configured, error };
}

export async function probeExecutable({ cmd, probeArgs, shell }, { timeoutMs, cwd } = {}) {
  if (!cmd) return { ok: false, latencyMs: 0 };
  return runBoundedCommand(cmd, probeArgs, { timeoutMs, cwd, shell, exactExecutable: true });
}

export function versionFromProbe(probe) {
  if (!probe.ok) return null;
  return (probe.stdout.trim() || probe.stderr.trim()).split(/\r?\n/, 1)[0].trim() || null;
}

function escapeCmdChars(value) {
  return value.replace(/[()%!^"&|<>\t ]/g, '^$&');
}

function quoteCmdArgument(arg) {
  const quoted = String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&');
  return escapeCmdChars(`"${quoted}"`);
}

function cmdShellSpec(commandLine) {
  // /s removes just the outer quotes. Let cmd.exe parse the escaped command and arguments.
  return {
    spawnCommand: process.env.ComSpec || 'cmd.exe',
    spawnArgs: ['/d', '/s', '/c', `"${commandLine}"`],
    shell: false,
    windowsVerbatimArguments: true
  };
}

/**
 * Resolve a CLI command cleanly on Windows without triggering Node DEP0190:
 * - Direct .exe executables run with shell: false
 * - Windows .cmd/.bat shims (common for global npm CLIs like codex/claude/dsh)
 *   are invoked via cmd.exe /d /s /c with shell: false
 */
export function resolveSpawnSpec(command, args, forceShell = false, exactExecutable = false) {
  const windows = process.platform === 'win32';
  if (forceShell) {
    if (!exactExecutable) return { spawnCommand: command, spawnArgs: args, shell: true };
    if (windows) return cmdShellSpec([quoteCmdArgument(command), ...args].join(' '));
    const quoted = `'${command.replace(/'/g, "'\\''")}'`;
    return { spawnCommand: '/bin/sh', spawnArgs: ['-c', [quoted, ...args].join(' ')], shell: false };
  }
  if (!windows) {
    return { spawnCommand: command, spawnArgs: args, shell: false };
  }

  const lower = command.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return cmdShellSpec([quoteCmdArgument(path.normalize(command)), ...args.map(quoteCmdArgument)].join(' '));
  }
  if (exactExecutable || lower.endsWith('.exe') || lower.endsWith('.com')) {
    return { spawnCommand: command, spawnArgs: args, shell: false };
  }

  // If explicit path without extension or bare binary name, search PATH with .EXE before .CMD/.BAT
  const hasSep = command.includes('/') || command.includes('\\');
  const baseName = hasSep ? path.basename(command) : command;
  const dirs = hasSep ? [path.dirname(path.resolve(command))] : (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidate = findPathExecutable(baseName, process.cwd(), dirs);
  if (candidate) return resolveSpawnSpec(candidate, args, false, true);

  return { spawnCommand: command, spawnArgs: args, shell: false };
}

/**
 * Run a bounded read-only probe command without shell injection.
 */
export function runBoundedCommand(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 8000;
  const maxOutput = options.maxOutputChars ?? 256 * 1024;
  const cwd = options.cwd || process.cwd();
  const startedAt = Date.now();
  const { spawnCommand, spawnArgs, shell, windowsVerbatimArguments } = resolveSpawnSpec(
    command, args, Boolean(options.shell), options.exactExecutable
  );

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    const outDecoder = createLineDecoder('utf-8');
    const errDecoder = createLineDecoder('utf-8');
    const finish = (code, error, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const line of outDecoder.flush()) {
        if (stdout.length < maxOutput) stdout += line;
      }
      for (const line of errDecoder.flush()) {
        if (stderr.length < maxOutput) stderr += line;
      }
      resolve({
        ok: !timedOut && code === 0,
        exitCode: code ?? -1,
        stdout,
        stderr: stderr || error || '',
        timedOut,
        latencyMs: Date.now() - startedAt
      });
    };

    let child;
    try {
      child = spawn(spawnCommand, spawnArgs, {
        cwd,
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments,
        shell,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      finish(-1, String(err.message || err));
      return;
    }

    timer = setTimeout(() => {
      finish(-1, null, true);
      killProcessTree(child);
      // A descendant can keep inherited pipes open after the probe process exits.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      for (const line of outDecoder.push(chunk)) {
        if (stdout.length < maxOutput) stdout += line;
      }
    });
    child.stderr.on('data', (chunk) => {
      for (const line of errDecoder.push(chunk)) {
        if (stderr.length < maxOutput) stderr += line;
      }
    });

    child.on('error', (err) => finish(-1, String(err.message || err)));
    child.on('close', (code) => finish(code));

    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText);
    }
    child.stdin.end();
  });
}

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
