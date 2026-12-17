// Generated from packages/agent-core/discovery.mjs in Trunks820/grow. Run npm run sync.
// Local inventory only. None of these sources grants permission to run an agent.
// Do not import provider libraries, follow install instructions or return paths/configuration.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registrations } from './registry.mjs';
import { findPathExecutable } from './cli.mjs';
import { agents, isDiscoveryId } from './catalog.mjs';

const win = process.platform === 'win32';
const known = new Set(agents.flatMap(a => [a.tool, ...a.aliases]));
const launchers = new Set(['self', 'constructor', 'prototype', 'node', 'npm', 'npx', 'bun', 'bunx', 'deno',
  'uv', 'uvx', 'python', 'python3', 'java', 'pnpm', 'yarn', 'bash', 'sh', 'zsh', 'env', 'cmd', 'pwsh', 'powershell']);
const nameHint = /(?:^|[-_.])(?:acp|ai-agent|coding-agent)(?:[-_.]|$)|(?:[-_.]code|[-_.]ai)(?:[-_.]cli)?$/i;
const agentHint = /\bagent[- ]client[- ]protocol\b|\b(?:ai|llm|code|coding|programming)[ -](?:coding[ -])?(?:agent|assistant)\b/i;
function describesAgent(description) {
  if (typeof description !== 'string') return false;
  if (/\b(?:for|with|to|your|of|by) (?:an? )?(?:ai |coding |llm )+(?:assistant|agent)s?\b/i.test(description)) return false;
  return agentHint.test(description);
}
const allowedPath = p => p && path.isAbsolute(p) && !/^[/\\]{2}/.test(p) && !/[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(p);
const localRoot = p => allowedPath(p) && path.relative(process.cwd(), p) !== '';
const commandId = name => name.replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();

// Bound filesystem work even on hosts with large package caches or generated directories.
function entries(dir, limit) {
  let stream;
  const names = [];
  try {
    if (!localRoot(dir)) return names;
    stream = fs.opendirSync(dir);
    for (let i = 0; i < limit; i++) {
      const entry = stream.readSync();
      if (!entry) break;
      if (!entry.name.startsWith('.')) names.push(entry);
    }
  } catch { /* A directory may be missing or inaccessible. */ }
  finally { stream?.closeSync(); }
  return names;
}

function metadata(file, jsonc = false) {
  try {
    if (!allowedPath(file)) return;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 512 * 1024) return;
    let text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (jsonc) {
      // Preserve comment delimiters and commas inside quoted strings.
      text = text.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, s => s[0] === '"' ? s : ' ')
        .replace(/"(?:[^"\\]|\\.)*"|,\s*([}\]])/g, (s, end) => end ?? s);
    }
    return JSON.parse(text);
  } catch { return; }
}

function packageBins(dirs, add) {
  const roots = new Set();
  for (const dir of dirs) {
    if (win) roots.add(path.join(dir, 'node_modules'));
    else if (path.basename(dir) === 'bin') roots.add(path.resolve(dir, '../lib/node_modules'));
  }
  let budget = 240;
  for (const root of roots) {
    for (const item of entries(root, 256)) {
      if (!item.isDirectory()) continue;
      const scope = path.join(root, item.name);
      const packages = item.name.startsWith('@')
        ? entries(scope, 64).filter(d => d.isDirectory()).map(d => path.join(scope, d.name)) : [scope];
      for (const dir of packages) {
        if (--budget < 0) return;
        const pkg = metadata(path.join(dir, 'package.json'));
        if (!pkg?.bin || typeof pkg.name !== 'string') continue;
        const keywords = Array.isArray(pkg.keywords) ? pkg.keywords.filter(k => typeof k === 'string') : [];
        if (!describesAgent(pkg.description) && !keywords.some(k => typeof k === 'string' && agentHint.test(k)) &&
            !pkg.dependencies?.['@agentclientprotocol/sdk'] && !nameHint.test(pkg.name.split('/').pop())) continue;
        const names = typeof pkg.bin === 'string' ? [pkg.name.split('/').pop()] : Object.keys(pkg.bin);
        for (const name of names.slice(0, 12)) {
          const script = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin[name];
          if (typeof script !== 'string') continue;
          const file = path.resolve(dir, script);
          if (!file.startsWith(dir + path.sep)) continue;
          try {
            if (fs.statSync(file).isFile()) add(name, 'package', name, file);
          } catch { /* Ignore a missing bin entry in a stale package manifest. */ }
        }
      }
    }
  }
}

function configuredAgents(home, add) {
  const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const zed = win && process.env.APPDATA ? process.env.APPDATA : config;
  for (const file of [path.join(home, '.jetbrains/acp.json'), path.join(zed, 'zed/settings.json')]) {
    const servers = metadata(file, true)?.agent_servers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
    // A configured provider may be stale. Require a real local executable, never just a launcher.
    for (const server of Object.values(servers).slice(0, 80)) {
      if (server?.enabled === false || typeof server?.command !== 'string') continue;
      const cmd = server.command.replace(/^~[/\\]/, () => home + path.sep);
      add(cmd, 'acp');
    }
  }
}

function desktopApps(home, add) {
  const local = process.env.LOCALAPPDATA;
  const roots = win ? [local && path.join(local, 'Programs'), process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    : process.platform === 'darwin' ? ['/Applications', path.join(home, 'Applications')] : [];
  for (const root of roots) {
    if (!localRoot(root)) continue;
    for (const item of entries(root, 384)) {
      if (!item.isDirectory() || (!win && !item.name.endsWith('.app'))) continue;
      const title = item.name.replace(/\.app$/, '');
      const slug = title.replace(/\s+/g, '-');
      if (!isDiscoveryId(slug.toLowerCase()) || known.has(slug.toLowerCase())) continue;
      const app = path.join(root, item.name);
      const exe = win ? path.join(app, title + '.exe') : path.join(app, 'Contents/MacOS', title);
      if (!nameHint.test(slug) && !/[a-z]Code$/.test(title)) {
        const pkg = metadata(path.join(app, win ? 'resources' : 'Contents/Resources', 'app', 'package.json'));
        if (!describesAgent(pkg?.description)) continue;
      }
      add(exe, 'desktop', slug);
    }
  }
}

// Return only the executable identity internally. Callers must not serialize the file path.
export function discoverInstalled() {
  const home = os.homedir();
  const search = (process.env.PATH || '').split(path.delimiter).map(d => win ? d.replace(/^"(.*)"$/, '$1') : d);
  if (win && process.env.APPDATA) search.push(path.join(process.env.APPDATA, 'npm'));
  if (!win) search.push(path.join(home, '.local/bin'));
  if (process.platform === 'darwin') search.push('/opt/homebrew/bin', '/usr/local/bin');
  const dirs = [...new Set(search.filter(localRoot))].slice(0, 96);
  const found = new Map();
  const seen = new Set();
  function add(command, detection, name = path.basename(command), script) {
    const tool = commandId(name);
    if (!isDiscoveryId(tool) || known.has(tool) || launchers.has(tool) || found.has(tool) || found.size >= 48) return;
    try {
      let file;
      if (path.isAbsolute(command)) {
        if (!localRoot(path.dirname(command)) || !allowedPath(command)) return;
        if (win && !/\.(exe|cmd|bat|com)$/i.test(command)) return;
        file = command;
      } else {
        if (path.basename(command) !== command || !/^[\w.+-]+$/.test(command)) return;
        file = findPathExecutable(command, process.cwd(), dirs);
      }
      if (!file) return;
      const real = fs.realpathSync.native(file);
      if (!localRoot(path.dirname(real)) || !fs.statSync(real).isFile() || seen.has(real)) return;
      if (!win) fs.accessSync(real, fs.constants.X_OK);
      seen.add(real);
      found.set(tool, { tool, file, detection, script });
    } catch { /* Incomplete installs are not candidates. */ }
  }
  for (const route of registrations()) {
    if (route.unavailable) continue;
    let real;
    try { real = fs.realpathSync.native(route.cmd); } catch { continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    found.set(route.id, { tool: route.id, file: route.cmd, detection: 'registered', registration: route });
  }
  configuredAgents(home, add);
  packageBins(dirs, add);
  for (const dir of dirs) {
    for (const entry of entries(dir, 8192)) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (win && !/\.(exe|com|cmd|bat)$/i.test(entry.name)) continue;
      const stem = win ? entry.name.slice(0, -4) : entry.name;
      if (nameHint.test(stem) || /[a-z]Code$/.test(stem)) add(path.join(dir, entry.name), 'name');
    }
  }
  desktopApps(home, add);
  return [...found.values()].sort((a, b) => a.tool.localeCompare(b.tool));
}
