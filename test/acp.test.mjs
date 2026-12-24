import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runAcp } from '../src/acp.mjs';

// This process speaks only to the test. No login, network, external agent or model.
const protocol = String.raw`
const fs = require('node:fs');
const lines = require('node:readline').createInterface({input:process.stdin});
const [mode, log] = process.argv.slice(2);
const send = msg => console.log(JSON.stringify({jsonrpc:'2.0',...msg}));
let current = 'edit';
const sid = mode==='review' && fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('session/prompt')
  ? 'fixture-review-session' : 'fixture-session';
const modes = () => ({currentModeId:current,availableModes:mode==='unsafe'?[{id:'plan'}]:[{id:'read-only'},{id:'edit'}]});
const config = value => [{id:'family',category:'model',type:'select',currentValue:value,options:[{value:'small'},{value:'large'}]}];
const info = () => ({sessionId:sid,modes:modes(),configOptions:config('small')});
function update(text, sessionId=sid, kind='agent_message_chunk'){
  send({method:'session/update',params:{sessionId,update:{sessionUpdate:kind,content:{type:'text',text}}}});
}
lines.on('line', line => {
  const {id,method,params,result} = JSON.parse(line);
  fs.appendFileSync(log, (method || 'reply-' + result?.outcome?.outcome) + '\n');
  if (method==='initialize') {
    const caps=mode==='load'?{loadSession:true}:mode==='new'?{}:{sessionCapabilities:{resume:{},close:{}}};
    send({id,result:{protocolVersion:mode==='version'?2:1,agentCapabilities:caps,agentInfo:{version:'1.2.3'}}});
  } else if(method==='session/new') send({id,result:info()});
  else if(method==='session/resume'||method==='session/load'){
    if(mode==='load')update('old transcript');
    send({id,result:info()});
  } else if(method==='session/set_config_option')send({id,result:{configOptions:config(params.value)}});
  else if(method==='session/set_mode'){current=params.modeId;send({id,result:{}});}
  else if(method==='session/close')send({id,result:{}});
  else if(method==='session/prompt'){
    if(mode==='permission')return send({method:'session/request_permission',id:900,params:{sessionId:sid}});
    if(mode==='timeout')return;
    if(mode==='protocol')return console.log('broken message');
    if(mode==='exit')return process.exit(0);
    if(mode==='change')send({method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'current_mode_update',currentModeId:'edit'}}});
    if(mode==='tool')send({method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'tool_call',kind:'read'}}});
    update('foreign','another-session');update('private',sid,'agent_thought_chunk');
    if(mode==='review'&&current==='read-only')update('VERDICT: PASS\n'+'~~~json\n{"verdict":"PASS","summary":"OK","findings":[],"acceptance":[{"id":"AC1","result":"pass","evidence":"verified"}]}\n~~~'.replaceAll('~',String.fromCharCode(96)));
    else if(mode==='impl')update('## 原因\n原因\n## 怎么解决的\n方案\n## 怎么验证的\n测试');
    else {update('你');update('好');}
    send({id,result:{stopReason:mode==='truncated'?'max_tokens':'end_turn',
      usage:{inputTokens:120,outputTokens:15,cachedReadTokens:0,_meta:{excluded:'private'}}}});
  }
});
`;

function rig(t, mode) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'acp-check-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const server = path.join(home, 'local agent.cjs');
  const log = path.join(home, 'requests.txt');
  fs.writeFileSync(server, protocol);
  const args = [server, mode, log];
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log,'utf8') : '';
  const call = options => runAcp({cmd:process.execPath,args},{cwd:home,timeoutMs:10000,prompt:'hello',...options});
  const cliPath = fileURLToPath(new URL('../bin/grow-loop.mjs',import.meta.url));
  const env = {...process.env,USERPROFILE:home,HOME:home,GROW_LOOP_STATE_DIR:'',GROW_LOOP_HOME:path.join(home,'loop-home')};
  const cli = (...params) => JSON.parse(execFileSync(process.execPath,[cliPath,...params],{env,cwd:home,encoding:'utf8',stdio:'pipe'}));
  const registration = ['agents','add','sky',process.execPath,'--acp','--review','--',...args];
  return {args,home,cli,calls,call,registration,env};
}

test('ACP v1 negotiates model and read-only mode and collects only assistant text for this turn',async t=>{
  const {call,calls}=rig(t,'good');
  const result=await call({model:'large',readOnly:true});
  assert.equal(result.text,'你好');
  assert.equal(result.sessionId,'fixture-session');
  assert.deepEqual(calls().trim().split('\n'),['initialize','session/new','session/set_config_option','session/set_mode','session/prompt']);
  assert.equal((await call({resumeSessionId:result.sessionId})).text,'你好');
  assert.match(calls(),/session\/resume/);
  const restore=rig(t,'load');
  assert.equal((await restore.call({resumeSessionId:result.sessionId})).text,'你好');
  assert.match(restore.calls(),/session\/load/);
});

test('ACP rejects invalid or unapproved replies and never replays the turn',async t=>{
  for (const [mode,options,code] of [
    ['new',{resumeSessionId:'old'},'ACP_RESUME'],['unsafe',{readOnly:true},'ACP_READ_ONLY'],
    ['good',{model:'unknown'},'ACP_CONFIG'],['version',{},'ACP_VERSION'],
    ['truncated',{},'ACP_INCOMPLETE'],['protocol',{},'ACP_PROTOCOL'],['exit',{},'ACP_EXIT'],
    ['permission',{},'ACP_PERMISSION'],['change',{readOnly:true},'ACP_READ_ONLY'],
    ['tool',{noTools:true},'ACP_PERMISSION'],['timeout',{timeoutMs:1800},'ACP_TIMEOUT']
  ]){
    const {call,calls}=rig(t,mode);
    await assert.rejects(call(options),{code});
    assert.equal(calls().split('\n').filter(m=>m==='session/prompt').length,
      ['new','unsafe','good','version'].includes(mode)?0:1,mode);
    if(mode==='timeout')assert.match(calls(),/session\/cancel/);
    if(mode==='permission')assert.match(calls(),/reply-cancelled/);
  }
});

test('local registration discovers opaque commands without running them and invalidates a changed program',t=>{
  const {cli,home,calls,registration}=rig(t,'good');
  const opaque=path.join(home,'opaque');
  fs.writeFileSync(opaque,'not an executable');
  assert.equal(cli('agents','add','unlisted',opaque).acp,false);
  assert.equal(cli('probe','--local','--host','cursor').tools.find(a=>a.tool==='unlisted').detection_only,'registered');
  fs.appendFileSync(opaque,'changed');
  assert.ok(cli('agents','list').some(a=>a.id==='unlisted'&&a.unavailable));
  cli('agents','remove','unlisted');
  assert.equal(cli(...registration).prompt_sent,false);
  const before=calls();
  const args=['probe','--local','--host','cursor','--reviewer','sky','--reviewer-model','default','--request','sample'];
  const cfg=cli(...args);
  assert.deepEqual(cfg.selection.pending,[]);
  assert.doesNotMatch(JSON.stringify(cfg),/local agent|acp-check-|requests.txt/);
  const pick=cli(...args,'--reuse',cfg.selection.fingerprint);
  assert.equal(pick.selection.executor.kind,'acp');
  assert.equal(pick.selection.executor.agent,'sky');
  assert.equal(calls(),before);
  cli('agents','remove','sky');
  assert.equal(cli(...args,'--reuse',cfg.selection.fingerprint).action,'ask_user');
});

function workspace(rig, implement) {
  const manifest = path.join(rig.home, 'spec.json');
  fs.writeFileSync(manifest, JSON.stringify({project:'acp',packs:[{id:'A',goal:'Review local change',scope_files:['a.txt'],acceptance_criteria:['Fixture acceptance']}]}));
  const {files}=rig.cli('init','--manifest',manifest,'--profile','standard-test');
  const config=JSON.parse(fs.readFileSync(files.config,'utf8'));
  config.executors={self:{kind:'self'},worker:{kind:'acp',agent:'sky',model:'default'},other:{kind:'acp',agent:'sky',model:'default'}};
  config.routing={tier1:implement?'worker':'self',tier2:'self',reviewer:'other'};
  fs.writeFileSync(files.config,JSON.stringify(config));
  rig.cli('next');
  return files;
}

test('selecting by name needs no protocol, preserves configured routes and binds the implementation identity', t => {
  const r = rig(t, 'impl');
  r.cli(...r.registration);
  assert.ok(r.cli('agents', 'available').some(item => item.tool === 'sky'));
  const manifest = path.join(r.home, 'by-name.json');
  fs.writeFileSync(manifest, JSON.stringify({project:'example',packs:[{
    id:'selected',goal:'Test role selection',scope_files:['a.txt'],acceptance_criteria:['OK']
  }]}));
  const {files} = r.cli('init', '--manifest', manifest);
  const before = r.calls();
  const route = r.cli('use', '--tier1', 'sky');
  assert.deepEqual(route.selected, {tier1:'sky'});
  assert.equal(route.dispatched, false);
  const config = JSON.parse(fs.readFileSync(files.config, 'utf8'));
  assert.equal(config.executors['local-sky'].kind, 'auto');
  assert.equal(config.routing.tier2, 'self');
  const shared = r.cli('use', '--reviewer', 'sky', '--host', 'cursor');
  assert.ok(shared.warnings?.length);
  const saved = JSON.parse(fs.readFileSync(files.config,'utf8'));
  assert.equal(saved.routing.reviewer, 'local-sky-reviewer');
  assert.equal(saved.routing.same_tool_review.reviewer, saved.routing.reviewer);
  assert.deepEqual(saved.executors['local-sky'],config.executors['local-sky']);
  assert.throws(() => r.cli('use', '--allow-same-tool-review'));
  config.executors.other = {kind:'acp',agent:'sky',model:'default'};
  config.routing.reviewer = 'other';
  fs.writeFileSync(files.config, JSON.stringify(config));
  r.cli('next');
  assert.equal(r.cli('dispatch','--dry-run').dry_run.agent,'sky');
  assert.equal(r.calls(),before);
  const run = r.cli('dispatch');
  assert.equal(run.result.session_id,'acp:fixture-session');
  assert.deepEqual(run.result.usage,{input_tokens:120,output_tokens:15,cache_read_tokens:0});
  r.cli('record','verify','--passed','--allow-self-report');
  assert.match(JSON.stringify(r.cli('next')), /REVIEWER_INVALID/);
  assert.equal(r.calls().split('\n').filter(m=>m==='session/prompt').length,1);

  // Explicit same-tool review still needs a separate read-only session.
  const same = rig(t, 'review');
  same.cli(...same.registration);
  const single = same.cli('init', '--manifest', manifest);
  const choose = (...extra) => same.cli('use','--tier2','sky','--tier1','sky','--reviewer','sky','--host','cursor',...extra);
  choose();
  const readConfig = () => JSON.parse(fs.readFileSync(single.files.config,'utf8'));
  const approved = readConfig();
  assert.equal(approved.routing.same_tool_review.reviewer, 'local-sky-reviewer');
  assert.notEqual(approved.routing.tier2, approved.routing.reviewer);
  assert.equal(choose('--allow-same-tool-review').same_tool_review, approved.routing.reviewer);
  assert.equal(choose().same_tool_review, approved.routing.reviewer);
  same.cli('next');
  const dev = same.cli('dispatch');
  same.cli('record','verify','--passed','--allow-self-report');
  assert.equal(same.cli('next').review_mode, 'same_tool');
  assert.throws(()=>same.cli('dispatch','--stage','review','--resume',dev.result.session_id,'--host','cursor'));
  const checked = same.cli('dispatch','--stage','review','--host','cursor');
  assert.equal(checked.result.read_only,true);
  assert.notEqual(checked.result.session_id,dev.result.session_id);
  assert.equal(checked.transition.outcome,'review_passed');
  assert.equal(checked.review_mode,'same_tool');
  assert.equal(JSON.parse(fs.readFileSync(single.files.state,'utf8')).packs.selected.last_review.review_mode,'same_tool');
  assert.doesNotMatch(same.calls(), /session\/resume|session\/load/);
});

test('Loop ACP returns a normal completion note and rejects an alias of the implementer at review',t=>{
  const r=rig(t,'impl');
  r.cli(...r.registration);
  workspace(r,true);
  const calls=r.calls();
  const dry=r.cli('dispatch','--dry-run');
  assert.equal(dry.dry_run.kind,'acp');
  assert.equal(r.calls(),calls);
  const run=r.cli('dispatch');
  assert.equal(run.result.status,'completed');
  assert.equal(run.result.session_id,'fixture-session');
  assert.deepEqual(run.result.usage,{input_tokens:120,output_tokens:15,cache_read_tokens:0});
  assert.doesNotMatch(fs.readFileSync(run.result.final_md,'utf8'),/foreign|private/);
  r.cli('record','verify','--passed','--allow-self-report');
  const next=r.cli('next');
  assert.equal(next.action,'PAUSE_FOR_HUMAN');
  assert.match(JSON.stringify(next),/REVIEWER_INVALID/);
  assert.equal(r.calls().split('\n').filter(m=>m==='session/prompt').length,1);
});

test('Loop checks a real ACP dispatch through the normal read-only review parser',t=>{
  const r=rig(t,'review');
  r.cli(...r.registration);
  workspace(r,false);
  r.cli('record','implement','--passed');
  r.cli('record','verify','--passed','--allow-self-report');
  const run=r.cli('dispatch','--stage','review');
  assert.equal(run.result.read_only,true);
  assert.equal(run.transition.outcome,'review_passed',JSON.stringify(run.transition));
});

test('a reviewer selected by name cannot be replaced by a hand-written review', t => {
  const r = rig(t,'review');
  r.cli(...r.registration);
  const files=workspace(r,false);
  // An unused fallback developer must not disqualify the reviewer.
  r.cli('use','--tier2','sky','--reviewer','sky','--host','cursor');
  r.cli('record','implement','--passed');
  r.cli('record','verify','--passed','--allow-self-report');
  const report = path.join(r.home,'hand.md');
  fs.writeFileSync(report, 'VERDICT: PASS\n' + '~~~json\n{"verdict":"PASS","summary":"OK","findings":[],"acceptance":[{"id":"AC1","result":"pass","evidence":"verified"}]}\n~~~'.replaceAll('~',String.fromCharCode(96)));
  assert.throws(() => r.cli('record','review','--reviewer','local-sky-reviewer','--report',report), /只读派单/);
  const config=JSON.parse(fs.readFileSync(files.config,'utf8'));
  config.executors.legacy={kind:'custom-cmd',executable:process.execPath,model:'default'};
  fs.writeFileSync(files.config,JSON.stringify(config));
  assert.throws(() => r.cli('record','review','--reviewer','legacy','--report',report), /只读派单/);
  const run = r.cli('dispatch','--stage','review','--host','cursor');
  assert.equal(run.result.read_only,true);
  assert.notEqual(run.review_mode,'same_tool');
  assert.equal(run.transition.outcome,'review_passed');
});

test('registered hosts are recognized during selection and dispatch, even outside the built-in catalog', t => {
  const r=rig(t,'review');
  r.cli(...r.registration);
  const host=path.join(r.home,'host.cmd');
  fs.writeFileSync(host,'',{mode:0o755});
  r.cli('agents','add','my-host',host);
  // Simulate a shell without any ambient assistant or parent process hints.
  for (const key of ['CODEX_THREAD_ID','CLAUDE_CODE_SESSION_ID','CLAUDECODE','DSH_SESSION_ID','DSH_SHELL','GROK_SESSION_ID'])
    delete r.env[key];
  r.env.PATH=path.dirname(process.execPath);
  const files=workspace(r,false);
  const config=JSON.parse(fs.readFileSync(files.config,'utf8'));
  config.executors.legacy={kind:'custom-cmd',executable:process.execPath,model:'default'};
  config.routing.tier1='legacy';
  fs.writeFileSync(files.config,JSON.stringify(config));
  assert.throws(()=>r.cli('use','--reviewer','sky','--host','my-host'),/同一工具/);
  config.routing.tier1='self';
  fs.writeFileSync(files.config,JSON.stringify(config));
  assert.equal(r.cli('use','--reviewer','sky','--host','my-host').dispatched,false);
  r.cli('record','implement','--passed');
  r.cli('record','verify','--passed','--allow-self-report');
  assert.equal(r.cli('dispatch','--dry-run','--stage','review','--host','my-host').dry_run.read_only,true);
  assert.doesNotMatch(r.calls(),/session\/prompt/);
});

test('ACP permission and transport errors stop Loop without spending a repair',t=>{
  const r=rig(t,'permission');
  r.cli(...r.registration);
  const files=workspace(r,true);
  const run=r.cli('dispatch');
  assert.equal(run.result.infra_error,'ACP_PERMISSION');
  assert.equal(run.transition.outcome,'paused_infra_blocked');
  assert.equal(JSON.parse(fs.readFileSync(files.state)).packs.A.tier1_repairs,0);
  const partial=rig(t,'truncated');
  partial.cli(...partial.registration);
  const spec=path.join(partial.home,'spec.json');
  fs.writeFileSync(spec,JSON.stringify({project:'acp',packs:[{id:'A',goal:'Check failure usage',scope_files:['a.txt'],acceptance_criteria:['Receipt available']}]}));
  partial.cli('init','--manifest',spec);
  partial.cli('use','--tier1','sky');
  partial.cli('next');
  const failed=partial.cli('dispatch');
  assert.equal(failed.result.status,'infra_error');
  assert.equal(failed.result.transport,'acp');
  assert.deepEqual(failed.result.usage,{input_tokens:120,output_tokens:15,cache_read_tokens:0});
  assert.equal(failed.result.final_md,null);
});
