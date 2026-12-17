// Generated from packages/agent-core/catalog.mjs in Trunks820/grow. Run npm run sync.
// The same data is used in the browser. No process access, secrets or user configuration.
export const agents = [
  { tool: 'codex', label: 'Codex', aliases: ['codex-cli'], kind: 'codex', digest: 'Codex', gapCheck: true },
  { tool: 'claude', label: 'Claude Code', aliases: ['claude-code'], kind: 'claude', digest: 'Claude Code', gapCheck: true },
  { tool: 'dsh', label: 'DeepSeek Harness', aliases: ['deepseek-harness'], kind: 'dsh', digest: 'DeepSeek Harness', gapCheck: true },
  { tool: 'agy', label: 'Antigravity', aliases: ['antigravity'], kind: 'custom-cmd', digest: 'Antigravity', gapCheck: true },
  { tool: 'grok', label: 'Grok', aliases: ['grok-build'], kind: 'custom-cmd', digest: 'Grok Build', gapCheck: true },
  { tool: 'gemini', label: 'Gemini', aliases: ['gemini-cli'], kind: 'custom-cmd', digest: 'Gemini', gapCheck: true },
  // Never start a desktop binary merely to inspect it. Check a selected CLI on demand.
  { tool: 'kimi', label: 'Kimi Code', aliases: ['kimi-cli'], desktop: ['Kimi', 'Kimi Code'], kind: 'custom-cmd', detectOnly: true, gapCheck: true },
  { tool: 'opencode', label: 'OpenCode', aliases: [], desktop: ['OpenCode'], kind: 'custom-cmd', detectOnly: true, gapCheck: true },
  { tool: 'zcode', label: 'ZCode', aliases: [], desktop: ['ZCode'], kind: 'custom-cmd', detectOnly: true },
  { tool: 'cursor', label: 'Cursor', aliases: ['cursor-agent'] }
];

// Metadata from an unknown program can be shown but can never enable an adapter.
export const discoveryKinds = ['acp', 'package', 'desktop', 'name', 'registered'];
export function isDiscoveryId(tool) {
  return typeof tool === 'string' && /^[a-z][a-z0-9._+-]{1,55}$/.test(tool) &&
    !['self', 'constructor', 'prototype'].includes(tool) &&
    !/^(?:sk-|gh[pousr]_|github_pat_|eyj)|[a-z0-9]{28,}/i.test(tool);
}

export const LOCAL_TOOLS = agents.filter(agent => agent.kind).sort((a, b) => a.tool.localeCompare(b.tool));
export const toolNames = Object.fromEntries(agents.map(({ tool, label }) => [tool, label]));
export const canCheckGaps = tool => agents.some(agent => agent.tool === tool && agent.gapCheck);
export function digestTool(tool) {
  const agent = agents.find(item => item.tool === tool);
  if (!agent?.digest) throw new Error('Unknown digest tool ' + tool);
  return { command: agent.tool, label: agent.digest };
}
