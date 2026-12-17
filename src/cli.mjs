// Generated from packages/agent-core/cli.mjs in Trunks820/grow. Run npm run sync.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function createLineDecoder(outputEncoding = 'utf-8') {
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

export function findPathExecutable(command, cwd, searchDirs) {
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
  options.signal?.throwIfAborted();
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
    const abort = () => {
      if (settled) return;
      killProcessTree(child);
      finish(-1, 'cancelled');
    };
    const finish = (code, error, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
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
        env: options.env ?? process.env,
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

    options.signal?.addEventListener('abort', abort, { once: true });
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
    child.stdin.on('error', abort);
    child.on('close', (code) => finish(code));

    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText);
    }
    child.stdin.end();
  });
}
