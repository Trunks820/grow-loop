// Generated from packages/agent-core/run-agent.mjs in Trunks820/grow. Run npm run sync.
// One named program, one task. No discovered metadata may supply launch arguments.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { findPathExecutable, runBoundedCommand } from './cli.mjs';
import { textDrivers } from './text-drivers.mjs';
import { readRegistration, registrations } from './registry.mjs';
import { runAcp } from './acp.mjs';
import { toolNames } from './catalog.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const error = (message, code = 'cli_failed', block = false) =>
  Object.assign(Error(message), { status: 400, reviewMessage: message, code, block });
const builtinAcp = new Map([
  ['grok', ['--no-auto-update', 'agent', 'stdio']],
  ['agy', ['acp']],
  ['dsh', ['--profile', 'acp']],
  ['kimi', ['acp']],
  ['opencode', ['acp']],
  ['gemini', ['--acp']]
]);
const reserved = new Set(['off', 'api', 'self']);
export function agentInfo(tool, cwd = process.cwd()) {
  if (typeof tool !== 'string' || reserved.has(tool)) return null;
  try {
    if (!textDrivers.has(tool) && !builtinAcp.has(tool)) {
      const r = readRegistration(tool);
      return r.acp ? { tool, exe: r.cmd, label: tool, fingerprint: r.stamp, registered: true,
        review: r.review, resume: r.resumable } : null;
    }
    const dirs = (process.env.PATH ?? '').split(path.delimiter).map(d => d.replace(/^"(.*)"$/, '$1'))
      .filter(d => path.isAbsolute(d) && !/^[/\\]{2}/.test(d) && !/[/\\]node_modules[/\\]\.bin[/\\]?$/i.test(d) &&
        path.relative(cwd, d) !== '');
    const exe = findPathExecutable(tool, cwd, dirs);
    if (!exe || !path.isAbsolute(exe)) return null;
    const real = fs.realpathSync.native(exe);
    for (const file of [exe, real]) {
      if (/^[/\\]{2}/.test(file) || /[/\\]node_modules[/\\]\.bin[/\\]/i.test(file) ||
        path.relative(cwd, path.dirname(file)) === '') return null;
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) return null;
    const driver = textDrivers.get(tool);
    return { tool, exe, label: driver?.label ?? toolNames[tool], review: true,
      fingerprint: hash(JSON.stringify([real, stat.size, stat.mtimeMs])), authCheck: Boolean(driver?.auth),
      ...(driver?.note && { note: driver.note }) };
  } catch { return null; }
}

// Inventory is local only. Custom commands must have an explicit independent-review grant.
export function textAgents() {
  const tools = new Set([...textDrivers.keys(), ...builtinAcp.keys()]);
  for (const route of registrations()) if (route.acp && route.review) tools.add(route.id);
  const seen = new Set();
  return [...tools].flatMap(tool => {
    const info = agentInfo(tool);
    if (!info?.review) return [];
    let real;
    try { real = fs.realpathSync.native(info.exe); } catch { return []; }
    if (seen.has(real)) return [];
    seen.add(real);
    return [info];
  });
}

function checked({ tool, fingerprint, root, role }) {
  const info = agentInfo(tool, root);
  if (!info) throw error('找不到所选工具，请重新检测。', 'cli_missing', true);
  if (role !== 'implement' && !info.review) throw error('未授权只读访问。', 'cli_permission', true);
  if (!fingerprint || fingerprint !== info.fingerprint)
    throw error('所选工具已变化，重新选择后再试。', 'cli_changed', true);
  return info;
}

function environment(tool, cwd, env) {
  const vars = { ...(env ?? process.env), CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1', NO_COLOR: '1',
    ...textDrivers.get(tool)?.env?.(cwd) };
  for (const key of ['CODEX_THREAD_ID','CLAUDECODE','CLAUDE_CODE_SESSION_ID','DAYSILL_DATA_DIR',
    'DAYSILL_VERSION','DSH_SESSION_ID','DSH_SHELL','GROK_SESSION_ID']) delete vars[key];
  return vars;
}

function classify(tool, text, timedOut) {
  const label = toolNames[tool] ?? tool;
  if (timedOut) return error(label + ' 响应超时，未重试。', 'cli_timeout');
  if (/\b429\b|rate.limit|quota|out of credits|insufficient.balance|usage limit/i.test(text))
    return error(label + ' 额度不足或请求被限流，未重试。', 'cli_quota');
  if (/\b40[13]\b|missing.credential|invalid.credential|not authenticated|not logged in|unauthenticat|authentication (required|failed)|unauthorized|invalid.api.key|DEEPSEEK_API_KEY|sign in|please log in/i.test(text))
    return error(label + ' 需要认证。' + (textDrivers.get(tool)?.note || '请先在原工具登录。'), 'cli_auth', true);
  if (/permission.denied|access.denied/i.test(text))
    return error(label + ' 权限不足，已停止。', 'cli_permission', true);
  return error(label + ' 未返回完整结果，请检查版本、登录与服务状态。');
}

// Keep only what the CLI says about its own failure: plain-text lines and error events.
// Replies and tool output can quote 401, quota or permission text from the work itself.
// Same rule as extractCliErrorText in adapters/base.mjs, which Daysill does not ship.
function cliErrorText(stdout) {
  return String(stdout ?? '').split(/\r?\n/).flatMap((raw, index) => {
    const line = raw.trim();
    if (!line) return [];
    // The first line of a truncated tail is usually the end of a JSON event.
    if (!line.startsWith('{')) return index === 0 && line.endsWith('}') ? [] : [line];
    try {
      const e = JSON.parse(line);
      return /error|fail/i.test(`${e.type ?? ''} ${e.subtype ?? ''} ${e.event ?? ''}`) ||
        e.error || e.result?.error || e.is_error === true ? [line] : [];
    } catch { return []; }
  }).join('\n');
}

function policyFile(cwd, extension, content) {
  const file = path.join(cwd, 'review-' + hash(content).slice(0,20) + '.' + extension);
  try { fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 }); }
  catch (err) { if (err.code !== 'EEXIST') throw err; }
  if (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== content)
    throw error('本机整理策略文件异常，已停止。');
  return file;
}

export function singleArgs(tool, model, cwd, role = 'gap', effort) {
  const name = model === 'default' ? '' : model;
  const modelArgs = name ? ['--model', name] : [];
  if (effort) {
    if (role !== 'gap' || !['codex','claude','agy'].includes(tool) ||
        !['none','minimal','low','medium','high','xhigh','max','ultra'].includes(effort))
      throw error('此工具不支持所选思考强度。', 'cli_version', true);
    if (tool === 'codex') modelArgs.push('-c', 'model_reasoning_effort="' + effort + '"');
    else modelArgs.push('--effort', effort);
  }
  return textDrivers.get(tool).args({ role, model: name, modelArgs,
    policy: (ext, text) => policyFile(cwd, ext, text) });
}

// Never send an authorization probe, version text or raw CLI output to the browser.
async function resolveAgent(options) {
  const { tool, cwd, signal, role } = options;
  const info = checked(options);
  const driver = textDrivers.get(tool);
  const workspace = role === 'implement' || role === 'review';
  const env = environment(workspace && tool === 'dsh' ? null : tool, cwd, options.env);
  if (!workspace && tool === 'dsh' && !env.DEEPSEEK_API_KEY) throw classify(tool, 'missing credential');
  const check = args => runBoundedCommand(checked(options).exe, args,
    { cwd, env, timeoutMs: 20000, exactExecutable: true, signal });
  if (info.registered) return { info, env, route: readRegistration(tool) };
  const version = await check(['--version']);
  const number = (version.stdout + version.stderr).match(/\b\d+\.\d+(?:\.\d+)?/);
  if (!version.ok || !number) throw error(info.label + ' 版本无法识别。', 'cli_version', true);
  let flags = '';
  if (driver?.requires || !driver) {
    const help = await check(driver?.help || ['--help']);
    if (help.ok) flags = help.stdout + '\n' + help.stderr;
  }
  const native = driver && (!driver.requires || driver.requires.every(flag => flags.includes(flag)));
  if (driver?.auth) {
    const auth = await check(driver.auth);
    if (!auth.ok || !driver.loggedIn(auth)) throw classify(tool, 'not logged in');
  }
  const args = builtinAcp.get(tool);
  // These are fixed subcommands of known CLIs. Never start a desktop application or import IDE arguments.
  const advertised = args && (tool === 'grok' || tool === 'dsh' ||
    (tool === 'gemini' ? /(?:^|\s)--acp\b/im.test(flags) : /^\s*(?:\w+\s+)?acp(?:\s|$)/im.test(flags)));
  const route = advertised ? { cmd: info.exe, args } : null;
  if (!native && !route) throw error(info.label + ' 当前版本缺少所需的调用或权限选项。', 'cli_version', true);
  if (!workspace && native) return { info, env, driver, version: number[0] };
  return { info, env, route, flags, driver: (native || workspace) ? driver : null, version: number[0] };
}

// Only fixed categories cross the UI boundary. Never echo server errors or stderr.
function agentFailure(tool, cause) {
  const code = cause.code;
  if (code === 'ACP_AUTH') return classify(tool, 'not logged in');
  if (code === 'ACP_QUOTA') return classify(tool, 'quota');
  if (code === 'ACP_TIMEOUT') return classify(tool, '', true);
  if (code === 'ACP_CANCELLED' || code === 'ACP_RESUME') return cause;
  if (code === 'ACP_READ_ONLY' || code === 'ACP_PERMISSION')
    return error('所选工具缺少所需的权限隔离，已停止。', 'cli_permission', true);
  const messages = {
    ACP_CONFIG: '无法确认所选模型或推理强度，请检查工具设置。',
    ACP_START: '工具启动失败，请检查安装位置和执行权限。',
    ACP_EXIT: '工具提前退出，未收到完整答复。',
    ACP_INCOMPLETE: '工具未正常结束本轮，未收到完整答复。',
    ACP_PROTOCOL: '工具返回了无法识别的消息，请核对版本。',
    ACP_LIMIT: '本次请求或回复过长。',
    ACP_VERSION: '当前工具版本不兼容。',
    ACP_UNSUPPORTED: '当前工具缺少所需接口。',
    ACP_RPC: '工具拒绝了请求，请核对模型、登录和工具版本。'
  };
  if (!Object.hasOwn(messages, code)) return error('工具调用失败，未重试。');
  return Object.assign(error(messages[code] + '未重试。'), { agentCode: code });
}

// Explicit setup only. Negotiate the selected model and read-only mode without
// sending a prompt. Live calls negotiate once, in their actual session.
export async function probeAgent(options) {
  const result = await resolveAgent(options);
  if (result.route && ['gap','digest'].includes(options.role)) {
    checked(options);
    try {
      await runAcp(result.route, { cwd: options.cwd, env: result.env, signal: options.signal,
        readOnly: true, noTools: true, model: options.model, timeoutMs: 20000 });
    } catch (cause) { throw agentFailure(options.tool, cause); }
    checked(options);
  }
  return result;
}

function workspaceSpec({ tool, role, model, resumeSessionId, runDir }, flags) {
  const review = role === 'review';
  const modelArgs = model && model !== 'default' ? ['--model', model] : [];
  const resume = resumeSessionId ? ['--resume', resumeSessionId] : [];
  const has = (...names) => names.every(n => flags.includes(n));
  if (tool === 'grok' && has('--permission-mode', '--sandbox', '--tools', '--single', 'streaming-messages-json',
      '--disable-web-search', '--no-subagents', '--no-memory', '--disallowed-tools', '--deny', 'stdin')) {
    return ['--no-memory','--no-subagents','--disable-web-search','--sandbox','enabled',
      '--output-format','streaming-messages-json','--permission-mode',review ? 'plan' : 'acceptEdits',
      '--deny','MCPTool(*)','--disallowed-tools','Agent,list_mcp_resources,read_mcp_resource,call_mcp_tool',
      ...(review ? ['--tools','read_file'] : []), ...resume, ...modelArgs,'--single'];
  }
  if (tool === 'agy' && has('--sandbox','--settings','--mode','--input-format','--output-format','--disable-slash-commands','stream-json')) {
    const deny = ['read_url','execute_url','download_url','mcp', ...(review ? ['write_file','command'] : [])];
    return ['--input-format','stream-json','--output-format','stream-json','--disable-slash-commands',
      '--mode',review ? 'plan' : 'accept-edits','--sandbox','--settings',
      JSON.stringify({permissions:{deny:deny.map(action=>action+'(*)')}}), ...resume, ...modelArgs];
  }
  if (tool === 'dsh' && has('--json','--permission-mode','--approval-policy','stdin')) {
    const patch = modelArgs.length ? ['--patch',policyFile(runDir, 'yml',
      '- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: '+JSON.stringify(model)+'\n')] : [];
    return ['headless', ...patch, '--permission-mode', review ? 'read-only' : 'workspace-write',
      '--approval-policy','never','--json', ...(resumeSessionId ? ['--session-id',resumeSessionId] : []), '-'];
  }
  return null;
}

function workspaceSession(events) {
  return events.map(e => e.session_id ?? e.sessionID ?? e.conversation_id ?? e.result?.conversation_id)
    .find(v => typeof v === 'string' && /^[\w][\w.:-]{0,255}$/.test(v));
}

function workspaceResult(tool, events) {
  const last = events.at(-1);
  if (events.some(e => e.event === 'error' || e.type === 'error' || e.is_error || e.result?.denied_actions?.length))
    throw error('工具报告了错误或权限申请被拒，未采纳本次结果。');
  let text;
  if (tool === 'grok' && last?.type === 'result' && !last.is_error && last.subtype === 'success') text = last.result;
  if (tool === 'agy' && last?.event === 'result' && last.result?.status === 'SUCCESS') text = last.result.response;
  if (tool === 'dsh' && last?.type === 'final' && last.reason?.kind === 'completed') text = last.text;
  return { text, sessionId: workspaceSession(events) };
}

export async function runAgent(options) {
  const { tool, cwd, role, model, prompt, signal, timeoutMs = 120000, onSubmit, resumeSessionId } = options;
  if (role === 'gap' && resumeSessionId != null)
    throw error('查漏只能使用新会话。', 'cli_permission', true);
  if (!['gap','digest','review','implement'].includes(role) || !prompt?.trim() ||
      model && !/^[\w][\w.:/+-]{0,95}$/.test(model)) throw error('请核对任务、角色和模型。');
  const workspace = role === 'implement' || role === 'review';
  const { info, driver, env, route, flags, version } = await resolveAgent(options);
  const args = workspace ? workspaceSpec(options, flags || '') : null;
  let sent = false;
  function submit() {
    if (sent) throw error('本次任务已经发出，不能重复提交。');
    signal?.throwIfAborted();
    checked(options);
    sent = true;
    onSubmit?.();
  }
  // Repairs keep their original transport. Only a failed negotiation before any
  // prompt may select the same executable's compatible native command.
  if (route && options.transport !== 'native' && (!args || role === 'implement' || options.transport === 'acp' || options.effort)) {
    try {
      const result = await runAcp(route, {
        cwd, env, model, signal, prompt, resumeSessionId, timeoutMs,
        effort: options.effort, readOnly: role !== 'implement', noTools: !workspace, onUsage: options.onUsage,
        beforePrompt: submit, onSessionStarted: (id, resume) => { if (resume) options.onSessionStarted?.(id); }
      });
      return { ...result, transport: 'acp' };
    } catch (e) {
      if (sent || !args || resumeSessionId || options.effort ||
          !['ACP_START','ACP_VERSION','ACP_UNSUPPORTED','ACP_PROTOCOL','ACP_EXIT'].includes(e.code)) {
        throw agentFailure(tool, e);
      }
    }
  }
  if (!driver || workspace && !args || options.transport === 'acp' || (role !== 'gap' && options.effort))
    throw error(info.label + ' 当前版本不支持所选角色、模型或会话。', 'cli_version', true);
  const command = args ?? singleArgs(tool, model, cwd, role, options.effort);
  const stdinText = driver.encode ? driver.encode(prompt) : prompt;
  submit();
  const result = await runBoundedCommand(info.exe, command, {
    cwd, env, signal, timeoutMs, exactExecutable: true, stdinText, maxOutputChars: workspace ? 4 * 1024 * 1024 : 256 * 1024
  });
  const lines = () => result.stdout.trim().split(/\r?\n/).flatMap(raw => {
    const line = raw.trim();
    // Permit only benign version notices. Unknown text or broken events may hide an error or tool call.
    if (!line || /^(?:new )?(?:update|version) available(?:!|: ?v?[\d.]+(?: (?:->|→) v?[\d.]+)?)?$/i.test(line)) return [];
    const event = JSON.parse(line);
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw Error();
    return [event];
  });
  // Usage is independent of success. Never interpret an error receipt as a deliverable.
  let events;
  if (workspace) {
    try {
      events = lines();
      const receipt = events.findLast(e => e.result?.usage || e.usage);
      options.onUsage?.(receipt?.result?.usage ?? receipt?.usage, events, workspaceSession(events));
    } catch {
      // Keep the original exit classification on malformed or truncated output.
    }
  }
  signal?.throwIfAborted();
  if (!result.ok && !result.timedOut && resumeSessionId &&
      /(?:no (?:conversation|session|thread) found|unknown session|(?:session|thread|conversation)[^\r\n]{0,160}(?:not found|does not exist|expired))/i.test(result.stderr))
    throw error('原会话已失效，请核对改动后用 --fresh。', 'cli_resume');
  if (!result.ok) throw classify(tool, result.stderr + '\n' + cliErrorText(result.stdout), result.timedOut);
  let output;
  try {
    if (workspace) {
      if (events) output = workspaceResult(tool, events);
    } else output = { text: driver.decode({
      get events() { return lines(); }, get json() { return JSON.parse(result.stdout); }
    }) };
  } catch (cause) {
    if (cause.reviewMessage) throw cause;
    // Malformed answers and raw diagnostics must never become a review.
  }
  if (typeof output?.text !== 'string' || !output.text.trim()) throw classify(tool, result.stderr + '\n' + cliErrorText(result.stdout));
  return { ...output, version, transport: 'native' };
}
