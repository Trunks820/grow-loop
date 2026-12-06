import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hasGlob, repoRelativePath } from './scope-paths.mjs';

const inlineCode = /`([^`\r\n]+)`/g;
const namedIdentifier = /(?<![\w$])[A-Za-z_$][\w$]*(?:[a-z0-9][A-Z]|_[A-Za-z0-9])[\w$]*/;
const call = /(?<![\w$])([A-Za-z_$][\w$]*)\(/;
const qualifiedName = /(?<![\w$])[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+/;
const commonNames = new Set(['main', 'init', 'test', 'setup']);
// Callers in these languages name the file without its extension.
const stemExtensions = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.java', '.kt', '.kts', '.cs', '.rs'
]);
// File names too common to point at one caller; shorter names are skipped by length.
const genericStems = new Set([
  'index', 'types', 'model', 'models', 'schema', 'utils', 'helper', 'helpers', 'common', 'shared',
  'config', 'const', 'constants', 'tests', 'setup', 'style', 'styles', 'router', 'routes', 'store',
  'state', 'client', 'server', 'views', 'settings', 'conftest', '__init__', '__main__'
]);

function fileStem(file) {
  const basename = path.posix.basename(file);
  const extension = path.posix.extname(basename);
  if (!stemExtensions.has(extension)) return null;
  const stem = basename.slice(0, -extension.length);
  // Skip test and declaration names such as orderService.test.ts and global.d.ts.
  if (stem.includes('.') || stem.length < 5 || genericStems.has(stem.toLowerCase())) return null;
  return stem;
}

export function namesCode(hint) {
  return [...hint.matchAll(inlineCode)].some((match) => match[1].trim()) ||
    qualifiedName.test(hint) || /[\w/-]+\.[A-Za-z0-9]+\b/.test(hint) ||
    namedIdentifier.test(hint) || call.test(hint);
}

function functionNames(hint) {
  const names = Array.from(hint.matchAll(new RegExp(call, 'g')), (match) => match[1]);
  const prose = hint.replace(inlineCode, (_, code) => {
    const symbol = code.trim();
    if (/^[A-Za-z_$][\w$]*$/.test(symbol)) names.push(symbol);
    else if (/^[\w$.]+$/.test(symbol) && namedIdentifier.test(symbol.split('.').at(-1))) {
      names.push(symbol.split('.').at(-1));
    }
    return ' ';
  });
  // Ignore file references before looking for unquoted camelCase and snake_case names.
  const text = prose.replace(/[\w./\\-]+\.[A-Za-z0-9]+\b/g, ' ');
  names.push(...Array.from(text.matchAll(new RegExp(namedIdentifier, 'g')), (match) => match[0]));
  return names.filter((name) => name.length >= 4 && !commonNames.has(name));
}

export function scanReferences(repoDir, stateDir, { scope_files = [], co_change_files = [], pitfalls = [] }) {
  const normalizeFiles = (files) => (Array.isArray(files) ? files : [])
    .filter((file) => typeof file === 'string' && file.trim())
    .map((file) => repoRelativePath(file, repoDir))
    .filter(Boolean);
  const scope = normalizeFiles(scope_files);
  const coChange = normalizeFiles(co_change_files);
  const terms = new Map();
  for (const file of scope) {
    if (hasGlob(file)) continue;
    const basename = path.posix.basename(file);
    const extension = path.posix.extname(basename);
    if (extension && basename.length >= 4) terms.set(basename, false);
    if (extension === '.py') {
      const module = file.slice(0, -extension.length).replaceAll('/', '.');
      if (module.length >= 4) terms.set(module, false);
    }
  }
  for (const hint of Array.isArray(pitfalls) ? pitfalls : []) {
    if (typeof hint !== 'string') continue;
    for (const name of functionNames(hint)) {
      if (!terms.has(name)) terms.set(name, true);
    }
  }
  // Stems come last so their matches cannot crowd out the names a pitfall cites before the cap.
  for (const file of scope) {
    const stem = hasGlob(file) ? null : fileStem(file);
    if (stem && !terms.has(stem)) terms.set(stem, true);
  }

  const statePath = repoRelativePath(path.resolve(stateDir), repoDir);
  const exclusions = [...new Set([...scope, ...coChange])].map((file) =>
    hasGlob(file) ? `:(exclude,glob)${file}` : `:(exclude,literal)${file}`
  );
  if (statePath && statePath !== '.') exclusions.push(`:(exclude,literal)${statePath.replace(/\/$/, '')}/`);

  const options = {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 8 * 1024 * 1024,
    timeout: 5000,
    windowsHide: true
  };
  const matches = new Map();
  try {
    if (!terms.size) {
      const insideWorkTree = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], options).trim();
      if (insideWorkTree !== 'true') return { skipped: '当前目录不是 Git 工作树' };
      return { matches };
    }
    // Batch all fixed-string terms into a SINGLE git-grep spawn (every -w match is a subset of -F),
    // then assign matches in Node in exact term priority order and exact -w word-boundary semantics.
    const args = ['grep', '--untracked', '--exclude-standard', '-l', '-z', '-F', '-I'];
    for (const term of terms.keys()) args.push('-e', term);
    args.push('--', '.', ...exclusions);
    let candidateFiles = [];
    try {
      const output = execFileSync('git', args, options);
      candidateFiles = output.split('\0').filter(Boolean).map((file) => file.replace(/\\/g, '/'));
    } catch (error) {
      if (error.status !== 1) throw error;
    }
    if (!candidateFiles.length) return { matches };

    const contentCache = new Map();
    const readText = (file) => {
      if (contentCache.has(file)) return contentCache.get(file);
      let text = '';
      try {
        text = fs.readFileSync(path.join(repoDir, file), 'utf8');
      } catch {
        text = '';
      }
      contentCache.set(file, text);
      return text;
    };
    const wordRegex = (term) => {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`);
    };

    const singlePlain = terms.size === 1 && ![...terms.values()][0];
    for (const [term, wholeWord] of terms) {
      const re = wholeWord ? wordRegex(term) : null;
      for (const file of candidateFiles) {
        if (matches.has(file)) continue;
        if (singlePlain || (wholeWord ? re.test(readText(file)) : readText(file).includes(term))) {
          matches.set(file, term);
          if (matches.size === 30) return { matches };
        }
      }
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { skipped: 'Git 不可用' };
    if (error.code === 'ETIMEDOUT') return { skipped: 'Git 扫描超时' };
    if (error.code === 'ENOBUFS') return { skipped: 'Git 扫描输出超出缓冲区' };
    const stderr = String(error.stderr);
    if (stderr.includes('not a git repository')) return { skipped: '当前目录不是 Git 仓库' };
    if (stderr.includes('must be run in a work tree')) return { skipped: '当前目录不是 Git 工作树' };
    return { skipped: 'Git 无法读取仓库或完成引用扫描' };
  }
  return { matches };
}
