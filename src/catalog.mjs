// Generated from packages/agent-core/catalog.mjs in Trunks820/grow. Run npm run sync.
// The same data is used in the browser. No process access, secrets or user configuration.
export const agents = [
  { tool: 'codex', label: 'Codex', aliases: ['codex-cli'], kind: 'codex', digest: 'Codex CLI', gapCheck: true },
  { tool: 'claude', label: 'Claude Code', aliases: ['claude-code'], kind: 'claude', digest: 'Claude Code', gapCheck: true },
  { tool: 'dsh', label: 'DeepSeek Harness', aliases: ['deepseek-harness'], kind: 'dsh', digest: 'DeepSeek Harness' },
  { tool: 'agy', label: 'Antigravity', aliases: ['antigravity'], kind: 'custom-cmd', digest: 'Antigravity CLI' },
  { tool: 'grok', label: 'Grok', aliases: ['grok-build'], kind: 'custom-cmd', digest: 'Grok Build' },
  // An executable here is evidence of installation only. No automatic invocation.
  { tool: 'gemini', label: 'Gemini CLI', aliases: ['gemini-cli'], kind: 'custom-cmd', digest: 'Gemini CLI', detectOnly: true },
  { tool: 'kimi', label: 'Kimi Code', aliases: ['kimi-cli'], desktop: ['Kimi', 'Kimi Code'], kind: 'custom-cmd', detectOnly: true },
  { tool: 'opencode', label: 'OpenCode', aliases: [], desktop: ['OpenCode'], kind: 'custom-cmd', detectOnly: true },
  { tool: 'zcode', label: 'ZCode', aliases: [], desktop: ['ZCode'], kind: 'custom-cmd', detectOnly: true },
  { tool: 'cursor', label: 'Cursor', aliases: ['cursor-agent'] }
];

export const LOCAL_TOOLS = agents.filter(agent => agent.kind).sort((a, b) => a.tool.localeCompare(b.tool));
export const toolNames = Object.fromEntries(agents.map(({ tool, label }) => [tool, label]));
export const canCheckGaps = tool => agents.some(agent => agent.tool === tool && agent.gapCheck);
export function digestTool(tool) {
  const agent = agents.find(item => item.tool === tool);
  if (!agent?.digest) throw new Error('Unknown digest tool ' + tool);
  return { command: agent.tool, label: agent.digest };
}
