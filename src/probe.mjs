import fs from 'node:fs';
import path from 'node:path';
import { getAdapter, LOCAL_TOOLS } from './adapters/index.mjs';
import { probeExecutable, runBoundedCommand, versionFromProbe } from './adapters/base.mjs';
import { appendEvent, getStatePaths, writeJsonAtomic } from './state.mjs';
import { buildRedactor, defaultRedactor } from './redact.mjs';
import { localReviewDecision } from './reviewer.mjs';

function toolName(name) {
  const id = name?.toLowerCase().replace(/\.(exe|com|cmd|bat)$/, '');
  return LOCAL_TOOLS.find(({ tool, aliases }) => tool === id || aliases.includes(id))?.tool;
}

function identifyHost({ host, hostInstance = 'self', hostModel = null }) {
  // An installed CLI, a home directory or a configured provider does not identify the caller.
  const sessions = {
    codex: process.env.CODEX_THREAD_ID, claude: process.env.CLAUDE_CODE_SESSION_ID,
    dsh: process.env.DSH_SESSION_ID, grok: process.env.GROK_SESSION_ID
  };
  const signals = Object.keys(sessions).filter((tool) => sessions[tool]
    || (tool === 'claude' && process.env.CLAUDECODE === '1')
    || (tool === 'dsh' && process.env.DSH_SHELL === '1'));
  const tool = host === undefined ? (signals.length === 1 ? signals[0] : null) : toolName(host);
  return {
    session: sessions[tool],
    host: {
      tool: tool ?? null, source: !tool ? 'unknown' : host ? 'explicit' : 'environment',
      signals, instance_id: hostInstance, model: hostModel, model_source: hostModel ? 'declared' : 'unknown'
    }
  };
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
async function inspectLocalTool(entry, command, timeoutMs) {
  try {
    const adapter = getAdapter(entry.adapter);
    const probe = await adapter.probe(entry.tool, { executable: command }, { timeoutMs });
    const version = probe.cli_version?.match(/\b(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|dev)\.?\d*)?)\b/i)?.[1];
    if (!version) {
      entry.cli_status = probe.error === 'probe_timeout' ? 'timeout' : 'failed';
      entry.excluded = 'probe_failed';
      return;
    }
    entry.cli_status = 'ok';
    entry.version = version;
    entry.auth_status = probe.auth_status === 'configured_unverified' ? 'unknown' : probe.auth_status;
    entry.adapter_read_only = probe.capabilities.read_only;
    if (entry.auth_status === 'missing') entry.excluded = 'not_logged_in';
  } catch {
    entry.cli_status = 'failed';
    entry.excluded = 'probe_failed';
  }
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

  const { host, session } = identifyHost(options);
  const selected = toolName(reviewer) ?? reviewer;
  const cwd = process.cwd();
  // Resolve exactly as dispatch would. A relative or project-local command shadowing
  // the installed CLI must never silently select a different copy farther down PATH.
  const dirs = (process.env.PATH ?? '').split(path.delimiter)
    .map((dir) => process.platform === 'win32' ? dir.replace(/^"(.*)"$/, '$1') : dir)
    .filter((dir) => path.isAbsolute(dir) && path.relative(cwd, dir) !== '' && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir));
  const resolved = LOCAL_TOOLS.map(({ tool, kind }) => {
    const { cmd } = getAdapter(kind).resolveCommand({ executable: tool }, cwd);
    return { tool, kind, command: cmd, file: localFile(cmd) };
  });
  const hostFile = resolved.find(({ tool }) => tool === host.tool)?.file;
  const seen = new Set();
  const tools = resolved.map(({ tool, kind, command, file }) => {
    const instance = tool === selected ? options.instance ?? tool : tool;
    const entry = {
      tool, adapter: kind, found: Boolean(file), cli_status: 'unchecked', version: null,
      auth_status: 'unknown', adapter_read_only: null, actual_model: null, excluded: null
    };
    if (!host.tool) entry.excluded = 'host_unknown';
    else if (tool === host.tool || (file && file.id === hostFile?.id)) entry.excluded = 'current_host';
    else if (!file) entry.excluded = 'not_found';
    else if (command.includes('*') || !dirs.some((dir) => path.relative(dir, path.dirname(command)) === '')) entry.excluded = 'unsafe_path';
    else if (seen.has(file.id)) entry.excluded = 'duplicate';
    else if (instance === host.instance_id || instance === 'self') entry.excluded = 'same_instance';
    else if (selected && tool !== selected) entry.excluded = 'not_selected';
    if (file) seen.add(file.id);
    return entry;
  });
  await Promise.all(tools.map(async (entry, index) => {
    if (entry.excluded) return;
    const { command, file } = resolved[index];
    await inspectLocalTool(entry, command, timeoutMs);
    if (localFile(command)?.stamp !== file.stamp) entry.excluded = 'executable_changed';
  }));
  // Bind to a session where the host supplies one. Never return its ID or a local path.
  const selectedFile = resolved.find(({ tool }) => tool === selected)?.file;
  const identity = [session, hostFile?.stamp, selectedFile?.stamp];
  return localReviewDecision(host, tools, { ...options, reviewer: selected }, identity);
}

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

  const entries = Object.entries(executors);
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

  // Probe all configured executors and optional code intelligence hook concurrently.
  const [results, codeIntel] = await Promise.all([
    Promise.all(entries.map(async ([instanceId, instanceCfg]) => {
      const adapter = getAdapter(instanceCfg?.kind || 'self');
      const raw = await adapter.probe(instanceId, instanceCfg || {}, { timeoutMs, cwd: ctx.state.repo_dir });
      return redactor.redactValue(raw);
    })),
    probeIntel()
  ]);

  // The configured reviewer is checked the way a review dispatch checks it, before any package runs.
  const reviewer = config?.routing?.reviewer || config?.routing?.tier2 || config?.routing?.tier1 || 'self';
  const reviewerCfg = executors[reviewer];
  const reviewerWarning = reviewer === 'self' || (reviewerCfg && String(reviewerCfg.kind ?? 'self').toLowerCase() === 'self')
    ? `审查员「${reviewer}」是总控自己，派审查时会停下：在 routing.reviewer 指定另一个执行实例。`
    : !reviewerCfg ? `审查员「${reviewer}」不在 executors 里。`
      : !reviewerCfg.model ? `审查员「${reviewer}」没登记模型：在 executors.${reviewer} 里写上 "model"。` : null;

  const report = {
    probed_at: new Date().toISOString(),
    ...(reviewerWarning && { review_warnings: [redactor.redactString(reviewerWarning)] }),
    zero_custody_notice: 'Probes inspect local CLI presence/status only. No credential files read; no paid LLM calls made. Probe OK does not guarantee server quota.',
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
