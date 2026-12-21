// Generated from packages/agent-core/acp.mjs in Trunks820/grow. Run npm run sync.
// ACP v1 client for one stdio process. No filesystem, terminals or automatic approvals.
import { spawn } from 'node:child_process';
import { resolveSpawnSpec, killProcessTree } from './cli.mjs';

const MAX_FRAME = 2 * 1024 * 1024;
const fail = (code, message) => Object.assign(new Error(message), { code });
const protocolError = () => fail('ACP_PROTOCOL', 'ACP 消息不符合协议，已停止本次调用。');
const isText = v => typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\r\n\0]/.test(v);
const isReadOnly = value => /^(?:read[-_]?only|permission-profile:read-only)$/i.test(value);
const values = opt => (opt?.options ?? []).flatMap(v => v.options ?? [v]).map(v => v.value);

function transport(command, cwd, env, timeoutMs, signal, update) {
  const spec = resolveSpawnSpec(command.cmd, command.args, false, true);
  const child = spawn(spec.spawnCommand, spec.spawnArgs, {
    cwd, env, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments,
    detached: process.platform !== 'win32', shell: false, stdio: ['pipe', 'pipe', 'pipe']
  });
  let seq = 0, pending, stopped, sessionId, buffer = '';
  let closed;
  const exited = new Promise(resolve => { closed = resolve; });
  function send(obj) {
    if (!child.stdin.writable) throw protocolError();
    const line = JSON.stringify({ jsonrpc: '2.0', ...obj });
    if (Buffer.byteLength(line) > MAX_FRAME) throw fail('ACP_LIMIT', 'ACP 消息过大。');
    child.stdin.write(line + '\n');
  }
  function stop(err) {
    if (stopped) return;
    stopped = err;
    if (pending?.method === 'session/prompt' && sessionId) {
      try { send({ method: 'session/cancel', params: { sessionId } }); } catch {}
    }
    pending?.reject(err);
    pending = null;
    child.stdin.end();
  }
  const abort = () => stop(fail('ACP_CANCELLED', 'ACP 调用已取消。'));
  const timer = setTimeout(() => stop(fail('ACP_TIMEOUT', 'ACP 超时，未自动重派。')), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  child.stderr.resume(); // Raw agent logs can contain tokens and private paths.
  child.on('error', () => stop(fail('ACP_START', '无法启动已登记的 ACP 程序。')));
  child.stdin.on('error', () => stop(protocolError()));
  child.stdout.on('error', () => stop(protocolError()));
  child.stderr.on('error', () => {});
  child.on('close', () => {
    closed();
    stop(fail('ACP_EXIT', 'ACP 程序在收到完整结果前退出。'));
  });

  function handle(msg) {
    if (msg?.jsonrpc !== '2.0') throw protocolError();
    if (typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission' && msg.id != null) {
        send({ id: msg.id, result: { outcome: { outcome: 'cancelled' } } });
        throw fail('ACP_PERMISSION', '工具请求额外权限，未自动批准。请核对执行环境。');
      }
      if (msg.id != null) {
        send({ id: msg.id, error: { code: -32601, message: 'Client method not available' } });
        if (/^(fs|terminal)\//.test(msg.method)) throw fail('ACP_PERMISSION', '未授权客户端文件或终端操作。');
      } else if (msg.method === 'session/update' && pending?.method === 'session/prompt' &&
          msg.params?.sessionId === sessionId) {
        update(msg.params.update);
      }
      return;
    }
    if (!pending || msg.id !== pending.id) return; // No response for a different turn can settle this call.
    const { resolve, reject, method } = pending;
    pending = null;
    if (msg.error) {
      const auth = msg.error.code === -32000 || /unauthenticated|not logged in|authentication required|invalid api key/i.test(msg.error.message);
      const quota = /\b429\b|quota|rate.limit|out of credits/i.test(msg.error.message);
      const missing = ['session/resume', 'session/load'].includes(method) &&
        /not found|does not exist|expired|unknown session/i.test(String(msg.error.message));
      reject(auth ? fail('ACP_AUTH', '需要先在原工具登录。') :
        quota ? fail('ACP_QUOTA', '工具的额度不足或请求被限流。') :
        msg.error.code === -32601 ? fail('ACP_UNSUPPORTED', '当前版本没有所需接口。') :
        missing ? fail('ACP_RESUME', '原会话已失效。请核对改动后用 --fresh。') :
        fail('ACP_RPC', 'ACP ' + method + ' 失败。请检查工具登录、参数和版本。'));
    } else if (!msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result)) {
      reject(protocolError());
    } else resolve(msg.result);
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (stopped) return;
    try {
      buffer += chunk;
      let eol;
      while ((eol = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 1);
        if (Buffer.byteLength(line) > MAX_FRAME) throw protocolError();
        if (line.trim()) handle(JSON.parse(line));
      }
      if (buffer.length > MAX_FRAME) throw protocolError();
    } catch (err) { stop(err.code?.startsWith('ACP_') ? err : protocolError()); }
  });
  return {
    call(method, params) {
      if (stopped) throw stopped;
      if (pending) throw protocolError();
      if (method === 'session/prompt') sessionId = params.sessionId;
      return new Promise((resolve, reject) => {
        pending = { id: ++seq, method, resolve, reject };
        try { send({ id: seq, method, params }); } catch (err) { stop(err); }
      });
    },
    async close() {
      clearTimeout(timer);
      process.removeListener('SIGINT', abort);
      process.removeListener('SIGTERM', abort);
      signal?.removeEventListener('abort', abort);
      if (!stopped) stop(fail('ACP_EXIT', 'ACP 连接已关闭。'));
      let grace;
      await Promise.race([exited, new Promise(resolve => { grace = setTimeout(resolve, 600); })]);
      clearTimeout(grace);
      if (child.pid && child.exitCode === null && child.signalCode === null) killProcessTree(child);
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      child.unref();
    }
  };
}

async function prepareSession(rpc, info, id, { model, effort, readOnly }) {
  let options = Array.isArray(info.configOptions) ? info.configOptions : [];
  const option = category => options.find(o => o.category === category && o.type === 'select');
  async function configure(category, value) {
    const opt = option(category);
    if (!opt || !values(opt).includes(value)) throw fail('ACP_CONFIG', '工具没有声明所选的 ' + category + '。');
    if (opt.currentValue === value) return;
    const changed = await rpc.call('session/set_config_option', { sessionId: id, configId: opt.id, value });
    if (!Array.isArray(changed.configOptions)) throw protocolError();
    options = changed.configOptions;
    if (option(category)?.currentValue !== value) throw fail('ACP_CONFIG', '工具未确认所选的 ' + category + '。');
  }
  if (model && model !== 'default') {
    if (option('model')) await configure('model', model);
    else if (info.models?.availableModels?.some(m => m.modelId === model)) {
      if (info.models.currentModelId !== model) await rpc.call('session/set_model', { sessionId: id, modelId: model });
    } else throw fail('ACP_CONFIG', '工具没有声明所选的模型。');
  }
  if (effort) await configure('thought_level', effort);
  if (readOnly) {
    const mode = option('mode');
    if (mode) {
      const value = values(mode).find(isReadOnly);
      if (!value) throw fail('ACP_READ_ONLY', 'ACP 工具未提供明确的只读模式。');
      await configure('mode', value);
    } else {
      const selected = info.modes?.availableModes?.find(m => isReadOnly(m.id));
      if (!selected) throw fail('ACP_READ_ONLY', 'ACP 工具未提供明确的只读模式。');
      if (selected.id !== info.modes.currentModeId) await rpc.call('session/set_mode', { sessionId: id, modeId: selected.id });
    }
  }
  if (effort && option('thought_level')?.currentValue !== effort) {
    throw fail('ACP_CONFIG', '切换权限后推理强度发生变化。');
  }
  if (model && model !== 'default' && option('model') && option('model').currentValue !== model) {
    throw fail('ACP_CONFIG', '切换权限后模型配置发生变化。');
  }
  const available = option('model') ? values(option('model')) : info.models?.availableModels?.map(m => m.modelId) ?? [];
  return { models: available.filter(v => typeof v === 'string' && /^[\w][\w.:/+-]{0,95}$/.test(v)).slice(0, 40) };
}

export async function runAcp(command, options) {
  const { cwd, env = process.env, timeoutMs = 30000, signal, resumeSessionId, prompt, initializeOnly,
    readOnly, onSessionStarted } = options;
  if (signal?.aborted) throw fail('ACP_CANCELLED', 'ACP 调用已取消。');
  let text = '';
  const rpc = transport(command, cwd, env, timeoutMs, signal, update => {
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      if (typeof update.content.text !== 'string') throw protocolError();
      text += update.content.text;
      if (text.length > MAX_FRAME) throw fail('ACP_LIMIT', 'ACP 回复过大。');
    }
    if (options.noTools && ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
      throw fail('ACP_PERMISSION', '本次查漏不允许使用工具，已停止。');
    }
    if (readOnly && (['edit', 'delete', 'move', 'execute'].includes(update?.kind) ||
        update?.sessionUpdate === 'current_mode_update' && !isReadOnly(update.currentModeId) ||
        update?.sessionUpdate === 'config_option_update' &&
        update.configOptions?.some(o => o.category === 'mode' && !isReadOnly(o.currentValue)))) {
      throw fail('ACP_READ_ONLY', '只读会话报告了操作或模式变化，拒绝采纳本次结果。');
    }
  });
  try {
    const init = await rpc.call('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'grow', version: '1' }
    });
    if (init.protocolVersion !== 1) throw fail('ACP_VERSION', '该程序不支持 ACP v1。');
    const caps = init.agentCapabilities ?? {};
    const resume = caps.sessionCapabilities?.resume ? 'session/resume' : caps.loadSession ? 'session/load' : null;
    const version = init.agentInfo?.version;
    const meta = { version: isText(version) && /^[\w.+-]{1,64}$/.test(version) ? version : null, resume };
    if (initializeOnly) return meta;
    const opening = { cwd, mcpServers: [] };
    let info;
    if (resumeSessionId) {
      if (!resume) throw fail('ACP_RESUME', '工具不支持恢复会话。请核对改动后用 --fresh。');
      info = await rpc.call(resume, { ...opening, sessionId: resumeSessionId });
    } else info = await rpc.call('session/new', opening);
    const id = resumeSessionId || info.sessionId;
    if (!isText(id) || (info.sessionId != null && id !== info.sessionId)) throw protocolError();
    Object.assign(meta, await prepareSession(rpc, info, id, options));
    if (prompt === undefined) {
      if (caps.sessionCapabilities?.close) await rpc.call('session/close', { sessionId: id });
      return meta;
    }
    options.beforePrompt?.();
    onSessionStarted?.(id, resume);
    const result = await rpc.call('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: prompt }] });
    // Only the prompt receipt reports tokens. usage_update.used is context occupancy.
    options.onUsage?.(result.usage);
    if (result.stopReason !== 'end_turn' || !text.trim()) {
      throw fail(result.stopReason === 'cancelled' ? 'ACP_CANCELLED' : 'ACP_INCOMPLETE', 'ACP 本轮未正常完成或没有有效答复。');
    }
    return { ...meta, sessionId: id, text: text.trim() };
  } finally { await rpc.close(); }
}
