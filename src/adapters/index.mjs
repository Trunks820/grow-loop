import { selfAdapter } from './self.mjs';
import { codexAdapter } from './codex.mjs';
import { claudeAdapter } from './claude.mjs';
import { dshAdapter } from './dsh.mjs';
import { customCmdAdapter } from './custom-cmd.mjs';

const REGISTRY = new Map([
  ['self', selfAdapter],
  ['codex', codexAdapter],
  ['claude', claudeAdapter],
  ['dsh', dshAdapter],
  ['custom-cmd', customCmdAdapter]
]);

export function getAdapter(kind) {
  const adapter = REGISTRY.get(String(kind || 'self').toLowerCase());
  if (!adapter) {
    throw new Error(`Unsupported executor adapter kind "${kind}". Supported: ${[...REGISTRY.keys()].join(', ')}`);
  }
  return adapter;
}

export function listAdapterKinds() {
  return [...REGISTRY.keys()];
}

// Only fixed, known version commands may be run without a workspace. The generic
// driver can probe a binary but cannot infer its read-only invocation.
export const LOCAL_TOOLS = [
  { tool: 'agy', kind: 'custom-cmd', aliases: ['antigravity'] },
  { tool: 'claude', kind: 'claude', aliases: ['claude-code'] },
  { tool: 'codex', kind: 'codex', aliases: ['codex-cli'] },
  { tool: 'dsh', kind: 'dsh', aliases: ['deepseek-harness'] },
  { tool: 'grok', kind: 'custom-cmd', aliases: ['grok-build'] }
];
