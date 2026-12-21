// Generated from packages/agent-core/local-probe.mjs in Trunks820/grow. Run npm run sync.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getAdapter, LOCAL_TOOLS } from './adapters/index.mjs';
import { defaultRedactor } from './redact.mjs';
import { localReviewDecision } from './reviewer.mjs';
import { identifyHost } from './host.mjs';
import { discoverInstalled } from './discovery.mjs';
import { agentInfo } from './run-agent.mjs';
import { canCheckGaps } from './catalog.mjs';
import { runBoundedCommand } from './cli.mjs';

function toolName(name) {
  const id = name?.toLowerCase().replace(/\.(exe|com|cmd|bat)$/, '');
  return LOCAL_TOOLS.find(({ tool, aliases }) => tool === id || aliases.includes(id))?.tool;
}

function localFile(command) {
  if (!command) return null;
  try {
    const file = fs.realpathSync.native(command);
    const stat = fs.statSync(file, { bigint: true });
    const id = stat.ino ? `${stat.dev}:${stat.ino}` : process.platform === 'win32' ? file.toLowerCase() : file;
    return { id, stamp: [command, file, id, stat.size, stat.mtimeNs, stat.ctimeNs].join('|') };
  } catch {
    return null;
  }
}

// Only return a version number. Neither CLI diagnostics nor account details belong in a choice.
// Models are listed for discovery only, so a catalog change never alters a fingerprint.
async function inspectLocalTool(entry, command, timeoutMs, withModels, withEfforts) {
  try {
    const adapter = getAdapter(entry.adapter);
    const [probe, models] = await Promise.all([
      adapter.probe(entry.tool, { executable: command }, { timeoutMs }),
      withModels && adapter.listModels ? adapter.listModels({ executable: command }, { timeoutMs, withEfforts }) : null
    ]);
    const version = probe.cli_version?.match(/\b(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|dev)\.?\d*)?)\b/i)?.[1];
    if (!version) {
      entry.cli_status = probe.error === 'probe_timeout' ? 'timeout' : 'failed';
      entry.excluded = 'probe_failed';
      return;
    }
    entry.cli_status = 'ok';
    entry.version = version;
    if (withEfforts && entry.tool === 'codex' && models) {
      entry.models = models.map(m => m.model);
      entry.efforts = models;
    } else entry.models = models;
    entry.auth_status = probe.auth_status === 'configured_unverified' ? 'unknown' : probe.auth_status;
    entry.adapter_read_only = probe.capabilities.read_only;
    if (entry.auth_status === 'missing') entry.excluded = 'not_logged_in';
  } catch {
    entry.cli_status = 'failed';
    entry.excluded = 'probe_failed';
  }
}

// Only check known installation paths. Never run a desktop binary or inspect its data.
function desktopInstall(names = []) {
  for (const name of names) {
    const local = process.env.LOCALAPPDATA;
    const roots = process.platform === 'win32'
      ? [local && path.join(local, 'Programs'), process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
      : process.platform === 'darwin' ? ['/Applications', path.join(os.homedir(), 'Applications')] : [];
    for (const root of roots) {
      if (!root || !path.isAbsolute(root) || root.startsWith('\\\\')) continue;
      const candidate = process.platform === 'win32'
        ? path.join(root, name, name + '.exe')
        : path.join(root, name + '.app', 'Contents', 'Info.plist');
      const file = localFile(candidate);
      if (file) return file;
    }
  }
  return null;
}

// Standalone discovery. Never load a project, run configured probe_args or write a cache/event.
export async function probeLocalReview(options = {}) {
  const { timeoutMs = 8000, request, reviewer, reuse } = options;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
    throw new Error('本机探测超时请指定 1 到 60000 毫秒的整数。');
  }
  for (const key of ['host', 'hostInstance', 'hostModel', 'request', 'reviewer', 'instance', 'reviewerModel', 'reuse']) {
    const value = options[key];
    if (value !== undefined && (typeof value !== 'string' || !/^[\w][\w./:+-]{0,127}$/.test(value)
        || defaultRedactor.redactString(value) !== value)) {
      throw new Error(`请为 ${key} 提供简短、非敏感的标识。`);
    }
  }
  if ((reviewer && !request) || (!reviewer && (reuse || options.instance || options.reviewerModel))) {
    throw new Error('选择或复核时请同时指定 --request 和 --reviewer。');
  }

  const discovered = discoverInstalled().filter(d => defaultRedactor.redactString(d.tool) === d.tool);
  const { host, session } = await identifyHost({ ...options, discovered });
  const selected = toolName(reviewer) ?? reviewer;
  const cwd = process.cwd();
  // Resolve exactly as dispatch would. A relative or project-local command shadowing
  // the installed CLI must never silently select a different copy farther down PATH.
  const dirs = (process.env.PATH ?? '').split(path.delimiter)
    .map((dir) => process.platform === 'win32' ? dir.replace(/^"(.*)"$/, '$1') : dir)
    .filter((dir) => path.isAbsolute(dir) && path.relative(cwd, dir) !== '' && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir));
  const resolved = LOCAL_TOOLS.map(({ tool, kind, aliases = [], desktop, detectOnly }) => {
    for (const name of [tool, ...aliases]) {
      const { cmd } = getAdapter(kind).resolveCommand({ executable: name }, cwd);
      if (!cmd) continue;
      // Dispatch uses the canonical executable. Never probe an alias and then run a different binary.
      const discovery = name !== tool ? 'alias' : detectOnly ? 'path' : null;
      return { tool, kind, command: cmd, file: localFile(cmd), discovery };
    }
    const file = desktopInstall(desktop);
    return { tool, kind, file, discovery: file ? 'desktop' : null };
  });
  for (const { tool, file, detection, registration } of discovered) {
    const identity = localFile(file);
    if (!identity) continue;
    if (registration?.acp) {
      identity.stamp += '|' + registration.stamp;
      const item = { tool, kind: 'acp', file: identity, review: registration.review,
        discovery: registration.review ? null : 'registered' };
      if (registration.review || selected === tool) resolved.unshift(item);
      else resolved.push(item);
    } else resolved.push({ tool, kind: null, file: identity, discovery: detection });
  }
  const hostFile = resolved.find(({ tool }) => tool === host.tool)?.file;
  const seen = new Set();
  const tools = resolved.map(({ tool, kind, command, file, discovery, review }) => {
    const instance = tool === selected ? options.instance ?? tool : tool;
    const entry = {
      tool, adapter: kind, found: Boolean(file), ...(discovery && { detection_only: discovery }), cli_status: 'unchecked', version: null,
      auth_status: 'unknown', adapter_read_only: null, actual_model: null, models: null, excluded: null
    };
    if (kind === 'acp') entry.adapter_read_only = review;
    if (command && (!discovery || discovery === 'path') && canCheckGaps(tool) &&
        !['codex','claude'].includes(tool) && agentInfo(tool)?.exe === command) {
      // Selecting a tool authorizes a compatibility check, never a claim of login.
      delete entry.detection_only;
      entry.check_on_use = true;
      if (tool === 'dsh' && !process.env.DEEPSEEK_API_KEY) entry.text_auth_required = true;
      entry.adapter = 'auto';
      entry.adapter_read_only = true;
    }
    // Me's one-shot gap check can start the host's canonical driver afresh.
    // A second name for the same executable never makes it another tool.
    const sameHost = tool === host.tool;
    if (!host.tool) entry.excluded = 'host_unknown';
    else if (sameHost ? options.purpose !== 'gap' || !canCheckGaps(tool) || !command || entry.detection_only
      : file && file.id === hostFile?.id) entry.excluded = 'current_host';
    else if (!file) entry.excluded = 'not_found';
    else if (command && (command.includes('*') || !dirs.some((dir) => path.relative(dir, path.dirname(command)) === ''))) entry.excluded = 'unsafe_path';
    else if (seen.has(file.id)) entry.excluded = 'duplicate';
    else if (instance === host.instance_id || instance === 'self') entry.excluded = 'same_instance';
    else if (selected && tool !== selected) entry.excluded = 'not_selected';
    if (file && entry.excluded !== 'not_selected' && !(options.purpose === 'gap' && entry.excluded === 'current_host'))
      seen.add(file.id);
    return entry;
  });
  await Promise.all(tools.map(async (entry, index) => {
    if (entry.excluded || entry.detection_only || entry.adapter === 'acp') return;
    const { command, file } = resolved[index];
    const menu = !selected && options.withEfforts === true;
    if (!entry.check_on_use) await inspectLocalTool(entry, command, timeoutMs, !selected, menu);
    if (menu && !entry.excluded && ['claude', 'agy'].includes(entry.tool)) {
      const help = await runBoundedCommand(command, ['--help'], { timeoutMs, exactExecutable: true,
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: '1' } });
      const list = help.ok && (help.stdout + '\n' + help.stderr)
        .match(/--effort\b[^\n]{0,120}\s*\(([a-z,| ]+)\)/i);
      if (list) entry.efforts = [{ model: '*', levels: list[1].split(/[,|]/).map(s => s.trim()) }];
    }
    if (localFile(command)?.stamp !== file.stamp) entry.excluded = 'executable_changed';
  }));
  // Bind to a session where the host supplies one. Never return its ID or a local path.
  const selectedFile = resolved.find(({ tool }) => tool === selected)?.file;
  const identity = [session, hostFile?.stamp, selectedFile?.stamp];
  const report = localReviewDecision(host, tools, { ...options, reviewer: selected }, identity);
  const executor = report.selection?.executor;
  if (executor && executor.kind !== 'acp') {
    const info = agentInfo(selected);
    if (!info || info.exe !== resolved.find(item => item.tool === selected)?.command ||
        localFile(info.exe)?.stamp !== selectedFile?.stamp) {
      return { ...report, selection: null, action: 'ask_user', reason: 'executable_changed' };
    }
    executor.agent_fingerprint = info.fingerprint;
  }
  if (report.selection?.executor?.kind === 'acp') {
    report.selection.executor.registration_stamp = discovered.find(d => d.tool === selected).registration.stamp;
  }
  return report;
}
