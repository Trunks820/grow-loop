// Generated from packages/agent-core/text-drivers.mjs in Trunks820/grow. Run npm run sync.
// Reviewed command lines for a single text answer. No project directory, file tools or approval prompts.
import { digestTool } from './catalog.mjs';
import path from 'node:path';

const codex = {
  ...digestTool('codex'),
  auth:['login','status'],
  loggedIn:({stdout,stderr})=>/^(logged in|authenticated)\b/im.test(stdout+'\n'+stderr),
  args({modelArgs}){
    const args=['exec','--ephemeral','--ignore-user-config','--skip-git-repo-check','--sandbox','read-only','--json',
      '-c','web_search="disabled"','-c','agents.enabled=false','-c','notify=[]'];
    for(const flag of ['shell_tool','unified_exec','apps','plugins','hooks','browser_use','browser_use_external',
      'computer_use','image_generation','view_image','skill_search','workspace_dependencies','code_mode_host'])args.push('--disable',flag);
    return [...args,...modelArgs,'-'];
  },
  decode({events}){
    if(events.at(-1)?.type==='turn.completed'&&!events.some(e=>['error','turn.failed'].includes(e.type)||
      /tool_call|command_execution|web_search|file_change|collab/.test(e.item?.type??'')))
      return events.findLast(e=>e.type==='item.completed'&&e.item?.type==='agent_message')?.item?.text;
  }
};

const claude = {
  ...digestTool('claude'),
  auth:['auth','status'],
  loggedIn:({stdout})=>/"loggedIn"\s*:\s*true|^logged in\b/im.test(stdout),
  args:({modelArgs})=>['-p','--safe-mode','--tools','','--strict-mcp-config','--no-session-persistence',
    '--permission-mode','plan','--output-format','json',...modelArgs],
  decode({json}){
    if(json.type==='result'&&!json.is_error&&json.subtype==='success')return json.result;
  }
};

const agy = {
  ...digestTool('agy'),
  // Keep the reviewed executable stable during a batch. Does not change the
  // user's own CLI settings, other terminals or standalone updater.
  env:()=>({AGY_CLI_DISABLE_AUTO_UPDATE:'1'}),
  requires:['--input-format','--output-format','stream-json','--settings','--mode','--sandbox','--disable-slash-commands'],
  args({modelArgs}){
    const deny=['read_file','write_file','read_url','execute_url','download_url','command','mcp'].map(action=>action+'(*)');
    return ['--input-format','stream-json','--output-format','stream-json','--disable-slash-commands',
      '--mode','plan','--sandbox','--settings',JSON.stringify({permissions:{deny}}),...modelArgs];
  },
  encode:prompt=>JSON.stringify({event:'user',message:{content:prompt}})+'\n',
  decode({events}){
    const results=events.filter(e=>e.event==='result');
    if(results.length!==1||events.some(e=>e.event==='error'||e.event?.startsWith('tool')||
      e.event==='step_update'&&!['user_input','agent_response','planner_response','thinking'].includes(e.step_update?.step_type)))return;
    const {result}=results[0];
    if(result?.status==='SUCCESS'&&!result.denied_actions?.length&&!(result.num_turns>1))return result.response;
  }
};

const grok = {
  ...digestTool('grok'),
  help:['help'],requires:['--single','stdin','--tools','--disallowed-tools','--deny','--max-turns',
    '--no-memory','--no-subagents','--disable-web-search','--verbatim','streaming-messages-json','dontAsk'],
  env:()=>({GROK_DISABLE_AUTOUPDATER:'1'}),
  args:({modelArgs})=>['--no-memory','--no-subagents','--disable-web-search','--max-turns','1',
    '--tools','read_file','--disallowed-tools','read_file,Agent,list_mcp_resources,read_mcp_resource,call_mcp_tool',
    '--deny','MCPTool(*)','--permission-mode','dontAsk','--verbatim','--output-format','streaming-messages-json',
    ...modelArgs,'--single'],
  decode({events}){
    const end=events.at(-1);
    if(end?.type!=='result'||end.subtype!=='success'||end.is_error||end.num_turns>1||
      events.some(e=>e.type==='error'||e.type==='tool_use'||e.type==='tool_result'||
        e.message?.content?.some?.(part=>part.type==='tool_use'||part.type==='tool_result')))return;
    return end.result;
  }
};

const dsh = {
  ...digestTool('dsh'),
  note:'单次模式需要启动时已有 DEEPSEEK_API_KEY 环境变量。不会读取桌面端登录或修改你的 DSH 配置。',
  help:['headless','--help'],requires:['--json','--permission-mode','--approval-policy','stdin'],
  env:cwd=>({DSH_HOME:path.join(cwd,'dsh'),DSH_PERMISSION_MODE:'read-only'}),
  args({model,policy}){
    const disabled=['tool-bash','tool-pwsh','tool-jobs','tool-fs','tool-fs-search','tool-working-directory',
      'tool-skill','tool-subagent-control','tool-subagent','tool-subagent-fork','tool-workflow','tool-todo','tool-goal',
      'tool-web','skill-filesystem','agent-instructions','mcp-resources','session-title-llm','session-telemetry-otel'];
    const patch=disabled.map(id=>'- id: '+id+'\n  disabled: true\n');
    if(model)patch.push('- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: '+JSON.stringify(model)+'\n');
    return ['headless','--patch',policy('yml',patch.join('')),'--permission-mode','read-only','--approval-policy','never','--json','-'];
  },
  decode({events}){
    const end=events.at(-1);
    if(end?.type==='final'&&end.reason?.kind==='completed'&&!events.some(e=>/^tool_|^error$/.test(e.type)))return end.text;
  }
};

const gemini = {
  ...digestTool('gemini'),
  requires:['--admin-policy','--approval-mode','--allowed-mcp-server-names','--extensions','--output-format','--prompt'],
  args({modelArgs,policy,role}){
    const file=policy('toml','[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n');
    return ['--admin-policy',file,'--approval-mode','plan','--extensions','none',
      '--allowed-mcp-server-names','grow-no-servers','--output-format','json',...modelArgs,
      '--prompt',role==='gap'?'请仅回答标准输入中的问题。禁止调用工具。':'请只按标准输入的摘要返回要求的 JSON，不调用任何工具。'];
  },
  decode({json}){
    if(!json.error&&!json.stats?.tools?.totalCalls)return json.response;
  }
};

export const textDrivers = new Map([codex, claude, agy, grok, dsh, gemini].map(d => [d.command, d]));
