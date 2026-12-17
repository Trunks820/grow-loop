// Generated from packages/agent-core/agents.mjs in Trunks820/grow. Run npm run sync.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAcp } from './acp.mjs';
import { agentInfo, textAgents } from './run-agent.mjs';
import { discoverInstalled } from './discovery.mjs';
import { identifyHost } from './host.mjs';
import { programIdentity, describeRegistration, saveRegistration, readRegistration, registrations, forgetRegistration } from './registry.mjs';

function summary({ id, unavailable, acp, review }) {
  return unavailable ? { id, unavailable } : { id, acp, review };
}

export async function agentCommand(argv) {
  const [action = 'list', id, executable, ...rest] = argv;
  if (action === 'available') {
    const discovered = discoverInstalled();
    const { host } = await identifyHost({ discovered });
    const tools = textAgents();
    const hostKey = programIdentity(agentInfo(host.tool)?.exe ??
      discovered.find(d => d.tool === host.tool)?.file);
    const found = tools.map(({ tool, label, exe }) => ({
      tool, label, check_on_use: true,
      ...(tool === host.tool || hostKey && programIdentity(exe) === hostKey ? { current_host: true, implementation_only: true } : {})
    }));
    for (const item of registrations()) {
      if (item.acp && !item.review && !found.some(row => row.tool === item.id))
        found.push({ tool: item.id, label: item.id, implementation_only: true });
    }
    return found;
  }
  if (action === 'list') return registrations().map(summary);
  if (action === 'remove' && id && argv.length === 2) {
    forgetRegistration(id);
    return { removed: id };
  }
  let route, replace;
  if (action === 'add' && id && executable) {
    const end = rest.indexOf('--');
    const flags = end < 0 ? rest : rest.slice(0, end);
    const args = end < 0 ? [] : rest.slice(end + 1);
    if (flags.some(f => !['--acp', '--review', '--replace'].includes(f))) throw Error('请把传给程序的参数放在 -- 之后。');
    replace = flags.includes('--replace');
    if (!replace && registrations().some(r => r.id === id)) throw Error('该 ID 已登记，确认变更后可用 --replace。');
    route = describeRegistration(id, executable, args, flags.includes('--acp'), flags.includes('--review'));
  } else if (action === 'check' && id && argv.length === 2) {
    route = readRegistration(id);
  } else throw Error('agents list | add <id> <absolute-file> [--acp] [--review] [--replace] [-- args...] | check <id> | remove <id>');
  let details;
  if (route.acp) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grow-acp-check-'));
    try { details = await runAcp(route, { cwd, readOnly: route.review }); }
    finally { try { fs.rmdirSync(cwd); } catch {} }
  }
  if (action === 'add') saveRegistration({ ...route, resumable: Boolean(details?.resume) }, replace);
  return { ...summary(route), ...details, prompt_sent: false };
}
