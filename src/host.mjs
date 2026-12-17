// Generated from packages/agent-core/host.mjs in Trunks820/grow. Run npm run sync.
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { agents as HOST_TOOLS } from './catalog.mjs';

const run = promisify(execFile);

// A CLI shipped as a Node script runs as node; its package path names it.
const SCRIPT_PACKAGES = [
  [/[\\/]@anthropic-ai[\\/]claude-code[\\/]/i, 'claude'],
  [/[\\/]@openai[\\/]codex[\\/]/i, 'codex'],
  [/[\\/]@deepseek-ai[\\/]dsh[\\/]/i, 'dsh']
];

export function hostToolName(name, discovered = []) {
  const id = name?.toLowerCase().replace(/\.(exe|com|cmd|bat)$/, '');
  return HOST_TOOLS.find(({ tool, aliases }) => tool === id || aliases.includes(id))?.tool
    ?? discovered.find(item => item.tool === id)?.tool
    ?? discovered.find(item => item.registration && path.basename(item.file).toLowerCase().replace(/\.(exe|cmd|com|bat)$/, '') === id)?.tool;
}

// Names and parent links only. A command line is kept for Node processes, to read the package path.
export async function readProcessTable() {
  const options = { encoding: 'utf8', timeout: 5000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
  if (process.platform === 'win32') {
    const { stdout } = await run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance -ClassName Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,Name,' +
        "@{n='CommandLine';e={if ($_.Name -match '^(node|bun)(\\.exe)?$') { $_.CommandLine }}} | ConvertTo-Json -Compress"
    ], options);
    return [JSON.parse(stdout)].flat().map((row) => ({
      pid: row.ProcessId, ppid: row.ParentProcessId, name: row.Name, command: row.CommandLine ?? ''
    }));
  }
  const [{ stdout: names }, { stdout: lines }] = await Promise.all([
    run('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'comm='], options),
    run('ps', ['-A', '-o', 'pid=', '-o', 'args='], options)
  ]);
  const commands = new Map(Array.from(lines.matchAll(/^[ \t]*(\d+)[ \t]+(.*)$/gm), ([, pid, line]) => [Number(pid), line]));
  return Array.from(names.matchAll(/^[ \t]*(\d+)[ \t]+(\d+)[ \t]+(.+)$/gm), ([, pid, ppid, name]) => ({
    pid: Number(pid), ppid: Number(ppid), name: name.trim(), command: commands.get(Number(pid)) ?? ''
  }));
}

function processTool({ name, command }, discovered) {
  const id = name.split(/[\\/]/).at(-1).toLowerCase().replace(/\.exe$/, '');
  if (id === 'node' || id === 'bun') {
    const known = SCRIPT_PACKAGES.find(([pattern]) => pattern.test(command ?? ''))?.[1];
    if (known) return known;
    // Match only the script argument, never a file or a tool mentioned in a prompt.
    const arg = /^(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))/.exec(command ?? '');
    const script = arg?.[1] ?? arg?.[2];
    return script ? discovered.find(d => d.script && path.relative(d.script, script) === '')?.tool ?? null : null;
  }
  return hostToolName(id, discovered) ?? null;
}

// The closest known AI tool above pid. Shells, language servers and helpers in between are skipped.
export function nearestAiTool(processes, pid = process.pid, discovered = []) {
  const byPid = new Map(processes.map((row) => [row.pid, row]));
  const seen = new Set([pid]);
  let parent = byPid.get(byPid.get(pid)?.ppid);
  while (parent && !seen.has(parent.pid)) {
    const tool = processTool(parent, discovered);
    if (tool) return tool;
    seen.add(parent.pid);
    parent = byPid.get(parent.ppid);
  }
  return null;
}

export async function identifyHost({ host, hostInstance = 'self', hostModel = null, discovered = [], loadProcessTable = readProcessTable }) {
  // An installed CLI, a home directory or a configured provider does not identify the caller.
  const sessions = {
    codex: process.env.CODEX_THREAD_ID, claude: process.env.CLAUDE_CODE_SESSION_ID,
    dsh: process.env.DSH_SESSION_ID, grok: process.env.GROK_SESSION_ID
  };
  const signals = Object.keys(sessions).filter((tool) => sessions[tool]
    || (tool === 'claude' && process.env.CLAUDECODE === '1')
    || (tool === 'dsh' && process.env.DSH_SHELL === '1'));
  let tool = host === undefined ? (signals.length === 1 ? signals[0] : null) : hostToolName(host, discovered);
  let source = !tool ? 'unknown' : host ? 'explicit' : 'environment';
  // Antigravity and Cursor set no session variable, and a nested tool inherits its parent's.
  if (host === undefined && !tool) {
    try { tool = nearestAiTool(await loadProcessTable(), process.pid, discovered); } catch { tool = null; }
    if (tool) source = 'parent_process';
  }
  return {
    session: sessions[tool],
    host: {
      tool: tool ?? null, source, signals, instance_id: hostInstance,
      model: hostModel, model_source: hostModel ? 'declared' : 'unknown'
    }
  };
}
