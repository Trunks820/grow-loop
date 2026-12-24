import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendEvent, ensureDir, getStatePaths, readEvents, readJsonSafe } from './state.mjs';
import { buildRedactor, maskSecretLines } from './redact.mjs';
import { projectWorkspace } from './workspace.mjs';
import { repoRelativePath } from './scope-paths.mjs';

// A lesson is one Markdown card: a few property lines for grow-loop, then the text for people.
// Existing team books stay in place. New project books are private to one worktree.

export const DEFAULT_PROJECT_DIR = 'loop-lessons';
export const MAX_SELECTED = 5;

const STATUS = { active: '在用', disabled: '停用' };
const ROLES = { dev: '开发', review: '审查' };
const KEYS = ['编号', '状态', '停用原因', '工具', '给谁', '对得上文件', '对得上标签', '建议共用', '出处', '你的原话'];
const LIST_KEYS = new Set(['给谁', '对得上文件', '对得上标签']);

export function growLoopHome() {
  return process.env.GROW_LOOP_HOME ? path.resolve(process.env.GROW_LOOP_HOME) : path.join(os.homedir(), '.grow-loop');
}

function sharedDirectory() {
  const home = growLoopHome();
  const configured = readJsonSafe(path.join(home, 'settings.json'), {})?.shared_lessons_dir;
  if (typeof configured !== 'string' || !configured.trim()) return path.join(home, 'lessons');
  const value = configured.trim().replace(/^~(?=$|[\\/])/, os.homedir());
  return path.resolve(home, value);
}

export function lessonDirs(ctx) {
  const configured = ctx.config?.lessons?.project_dir;
  const repo = ctx.state.repo_dir;
  const custom = typeof configured === 'string' && configured.trim();
  if (!custom && !fs.statSync(path.join(repo, DEFAULT_PROJECT_DIR), { throwIfNoEntry: false })?.isDirectory()) {
    const { lessonsDir } = projectWorkspace(repo);
    return { projectDir: lessonsDir, projectRel: displayShared(lessonsDir), sharedDir: sharedDirectory() };
  }
  const projectRel = (custom || DEFAULT_PROJECT_DIR)
    .replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return { projectDir: path.resolve(repo, projectRel), projectRel, sharedDir: sharedDirectory() };
}

// Repository-relative paths in the project lesson folder, which every package may change.
export function isLessonPath(ctx, file) {
  const { projectDir } = lessonDirs(ctx);
  const relative = path.relative(projectDir, path.resolve(ctx.state.repo_dir, file));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function parseList(value) {
  const inner = value.trim().replace(/^\[(.*)\]$/, '$1');
  return inner.split(/[,，]/).map((item) => item.trim().replace(/^(["'])(.*)\1$/, '$2').trim()).filter(Boolean);
}

function splitCard(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end === -1) return null;
  return { head: lines.slice(1, end), body: lines.slice(end + 1) };
}

function readSections(body) {
  let title = '';
  const sections = {};
  let current = null;
  let fence = null;
  for (const line of body) {
    // A heading inside a code block is part of the text. A block closes on a bare fence of its own kind;
    // a fence indented four spaces or more is code, not a fence.
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    const fenceLine = Boolean(marker) && (!fence
      || (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()));
    if (fenceLine) fence = fence ? null : marker[1];
    const heading = fence || fenceLine ? null : line.match(/^(#{1,2})\s+(.+?)\s*$/);
    if (heading?.[1] === '#' && !title) {
      title = heading[2];
      current = null;
    } else if (heading?.[1] === '##') {
      current = heading[2];
      sections[current] = [];
    } else if (current) {
      sections[current].push(line);
    }
  }
  const section = (name) => textBlock((sections[name] ?? []).join('\n'));
  return { title, do: section('要怎么做'), why: section('为什么') };
}

// A section's text without blank lines around it; the first line keeps its indentation, which can open code.
export function textBlock(text) {
  return String(text ?? '').replace(/^\s*\n/, '').trimEnd();
}

export function parseCard(text) {
  const parts = splitCard(text);
  if (!parts) return { error: '开头不是 --- 包起来的属性' };
  const props = {};
  for (const line of parts.head) {
    const match = line.match(/^\s*([^:：\s]+)\s*[:：]\s*(.*)$/);
    if (match && KEYS.includes(match[1])) props[match[1]] = match[2].trim();
  }
  const { title, do: action, why } = readSections(parts.body);
  if (!/^[PS]\d+$/.test(props['编号'] ?? '')) return { error: '缺编号（P001 或 S001 这样）' };
  if (!Object.values(STATUS).includes(props['状态'])) return { error: '状态要写「在用」或「停用」' };
  if (!title) return { error: '缺一行 # 标题' };
  if (!action) return { error: '缺「## 要怎么做」' };
  const roles = props['给谁'] === undefined ? Object.values(ROLES) : parseList(props['给谁']);
  return {
    card: {
      id: props['编号'],
      status: props['状态'] === STATUS.active ? 'active' : 'disabled',
      disabled_reason: props['停用原因'] || null,
      tool: props['工具'] || null,
      for: Object.entries(ROLES).filter(([, label]) => roles.includes(label)).map(([role]) => role),
      files: props['对得上文件'] ? parseList(props['对得上文件']) : [],
      tags: props['对得上标签'] ? parseList(props['对得上标签']) : [],
      suggest_share: props['建议共用'] === '是',
      source: props['出处'] || '',
      human: props['你的原话'] || null,
      title, do: action, why
    }
  };
}

function readFolder(dir, scope, warnings, displayDir) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.md')).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const cards = [];
  const seen = new Set();
  for (const name of names) {
    const file = path.join(dir, name);
    const shown = `${displayDir}/${name}`;
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      warnings.push(`错题本卡片 ${shown} 读不了，已跳过。`);
      continue;
    }
    const { card, error } = parseCard(text);
    if (error) {
      warnings.push(`错题本卡片 ${shown} 格式不对，已跳过：${error}。`);
      continue;
    }
    if (seen.has(card.id)) {
      warnings.push(`错题本卡片 ${shown} 的编号 ${card.id} 跟别的卡片重复，已跳过。`);
      continue;
    }
    seen.add(card.id);
    cards.push({ ...card, scope, file, path: shown, name });
  }
  return cards;
}

// The shared folder as people see it in reports and briefs: under the home folder it starts with ~.
function displayShared(dir) {
  const home = os.homedir();
  const relative = path.relative(home, dir);
  const inHome = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  return (inHome ? `~/${relative}` : dir).replace(/\\/g, '/');
}

export function loadCards(ctx) {
  const { projectDir, projectRel, sharedDir } = lessonDirs(ctx);
  const warnings = [];
  const project = readFolder(projectDir, 'project', warnings, projectRel);
  const shared = readFolder(sharedDir, 'shared', warnings, displayShared(sharedDir));
  for (const card of [...project, ...shared]) {
    if (card.status === 'active' && !card.tool && !card.files.length && !card.tags.length) {
      warnings.push(`错题本卡片 ${card.path} 没写对得上的文件、标签或工具，不会被挑进任务书。`);
    }
  }
  return { project, shared, warnings, projectDir, projectRel, sharedDir };
}

export function findCard(ctx, id) {
  const all = loadCards(ctx);
  const card = [...all.project, ...all.shared].find((item) => item.id === id);
  if (!card) throw new Error(`没有编号为 ${id} 的卡片。用 grow-loop lesson list 查编号。`);
  return { card, all };
}

// One more than the highest number in the folder, or ever handed out in this loop's events,
// so a card deleted by hand does not give its number to the next one.
function nextNumber(dir, prefix, issued = []) {
  let max = Math.max(0, ...issued.map((id) => Number(String(id).match(new RegExp(`^${prefix}(\\d+)$`))?.[1] ?? 0)));
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const name of names) {
    const fromName = name.match(new RegExp(`^${prefix}(\\d+)`))?.[1];
    let fromCard;
    if (name.toLowerCase().endsWith('.md')) {
      try {
        fromCard = parseCard(fs.readFileSync(path.join(dir, name), 'utf8')).card?.id.match(new RegExp(`^${prefix}(\\d+)$`))?.[1];
      } catch {
        // An unreadable file only keeps its file-name number.
      }
    }
    max = Math.max(max, Number(fromName ?? 0), Number(fromCard ?? 0));
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

function oneLine(value) {
  return String(value ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function shortTitle(title) {
  const cleaned = oneLine(title).replace(/[<>:"/\\|?*\u0000-\u001f#[\]]/g, '').replace(/\s+/g, '-');
  return [...cleaned].slice(0, 24).join('').replace(/[-.]+$/, '') || '卡片';
}

function formatList(items) {
  return `[${items.map(oneLine).filter(Boolean).join(', ')}]`;
}

export function renderCard(card) {
  const head = [`编号: ${card.id}`, `状态: ${card.status === 'disabled' ? STATUS.disabled : STATUS.active}`];
  if (card.disabled_reason) head.push(`停用原因: ${oneLine(card.disabled_reason)}`);
  if (card.tool) head.push(`工具: ${oneLine(card.tool)}`);
  head.push(`给谁: ${formatList((card.for?.length ? card.for : Object.keys(ROLES)).map((role) => ROLES[role]))}`);
  if (card.files?.length) head.push(`对得上文件: ${formatList(card.files)}`);
  if (card.tags?.length) head.push(`对得上标签: ${formatList(card.tags)}`);
  if (card.suggest_share) head.push('建议共用: 是');
  head.push(`出处: ${oneLine(card.source)}`);
  if (card.human) head.push(`你的原话: ${oneLine(card.human)}`);
  const body = [`# ${oneLine(card.title)}`, '', '## 要怎么做', textBlock(card.do)];
  if (textBlock(card.why).trim()) body.push('', '## 为什么', textBlock(card.why));
  return ['---', ...head, '---', ...body, ''].join('\n');
}

function redactorFor(ctx) {
  return buildRedactor(ctx.config?.redaction?.extra_patterns || []);
}

// Every card number this loop's events mention, written, shared or used, so none is handed out twice.
function issuedIds(ctx) {
  return readEvents(getStatePaths(ctx.stateDir).eventsPath)
    .flatMap(({ lesson_id: id, from_id: from, lessons_used: used }) => [id, from, ...(Array.isArray(used) ? used : [])])
    .filter((id) => typeof id === 'string');
}

// What a card says, as it may go into Git: the patterns first, then the line mask.
// The line mask reads the raw text, before the patterns change its quotes and backslashes.
function cleanCardText(ctx, fields) {
  const masked = { ...fields };
  for (const key of ['title', 'do', 'why', 'human']) masked[key] = maskSecretLines(masked[key]);
  return redactorFor(ctx).redactValue(masked);
}

function cleanLine(ctx, text) {
  return oneLine(redactorFor(ctx).redactString(maskSecretLines(String(text ?? ''))));
}

function writeNewCard(ctx, dir, prefix, fields) {
  ensureDir(dir);
  const clean = cleanCardText(ctx, fields);
  const id = nextNumber(dir, prefix, issuedIds(ctx));
  const card = { ...clean, id, status: 'active' };
  const file = path.join(dir, `${id}-${shortTitle(card.title)}.md`);
  fs.writeFileSync(file, renderCard(card), { encoding: 'utf8', flag: 'wx' });
  return { ...card, file };
}

// Change property lines in place so a person's edits to the card text are kept.
function rewriteProps(file, changes) {
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  const head = lines.slice(1, end);
  for (const [key, value] of Object.entries(changes)) {
    const index = head.findIndex((line) => line.match(/^\s*([^:：\s]+)\s*[:：]/)?.[1] === key);
    if (value === null) {
      if (index !== -1) head.splice(index, 1);
    } else if (index !== -1) {
      head[index] = `${key}: ${value}`;
    } else {
      const statusAt = head.findIndex((line) => /^\s*状态\s*[:：]/.test(line));
      head.splice(statusAt === -1 ? head.length : statusAt + 1, 0, `${key}: ${value}`);
    }
  }
  fs.writeFileSync(file, ['---', ...head, ...lines.slice(end)].join('\n'), 'utf8');
}

export function addProjectCard(ctx, fields, event = {}) {
  if (!oneLine(fields.title)) throw new Error('卡片要写「什么情况」（--title）。');
  if (!String(fields.do ?? '').trim()) throw new Error('卡片要写「要怎么做」（--do）。');
  if (!fields.tool && !fields.files?.length && !fields.tags?.length) {
    throw new Error('卡片要写对得上什么：--files、--tags 或 --tool 至少一项，不然不会被挑进任何任务书。');
  }
  const { projectDir, projectRel } = lessonDirs(ctx);
  const card = writeNewCard(ctx, projectDir, 'P', { ...fields, suggest_share: Boolean(fields.tool) });
  const shown = `${projectRel}/${path.basename(card.file)}`;
  appendEvent(ctx.stateDir, ctx.config, {
    type: 'lesson_added', lesson_id: card.id, path: shown, title: card.title, tool: card.tool ?? null, ...event
  });
  return { ...card, path: shown };
}

// Deletes the card by its number. Numbers are never handed out twice in a loop, so editing the card's
// text or renaming its file does not lose track of it.
export function deleteProjectCard(ctx, id, event = {}) {
  const card = loadCards(ctx).project.find((item) => item.id === id);
  if (!card) return null;
  fs.rmSync(card.file, { force: true });
  appendEvent(ctx.stateDir, ctx.config, { type: 'lesson_removed', lesson_id: card.id, path: card.path, ...event });
  return card;
}

export function disableCard(ctx, id, reason) {
  const { card } = findCard(ctx, id);
  const clean = cleanLine(ctx, reason);
  if (!clean) throw new Error('停用要写原因（--reason）。');
  rewriteProps(card.file, { 状态: STATUS.disabled, 停用原因: clean });
  appendEvent(ctx.stateDir, ctx.config, { type: 'lesson_disabled', lesson_id: id, path: card.path, reason: clean });
  return { ...findCard(ctx, id).card };
}

export function shareCard(ctx, id, human) {
  const clean = cleanLine(ctx, human);
  if (!clean) throw new Error('共用要附上人的原话（--human），没有人点头不能共用。');
  const { card } = findCard(ctx, id);
  if (card.scope !== 'project') throw new Error(`${id} 已经是共用的卡片。`);
  const { sharedDir } = lessonDirs(ctx);
  ensureDir(sharedDir);
  const sharedId = nextNumber(sharedDir, 'S', issuedIds(ctx));
  // The project card may have been edited by hand, so its text is cleaned again on the way out.
  const text = cleanCardText(ctx, { title: card.title, do: card.do, why: card.why });
  const shared = { ...card, ...text, id: sharedId, suggest_share: false, human: clean, source: `${card.source} · 原编号 ${card.id}` };
  const file = path.join(sharedDir, `${sharedId}-${shortTitle(shared.title)}.md`);
  fs.writeFileSync(file, renderCard(shared), { encoding: 'utf8', flag: 'wx' });
  fs.rmSync(card.file, { force: true });
  const shown = `${displayShared(sharedDir)}/${path.basename(file)}`;
  appendEvent(ctx.stateDir, ctx.config, {
    type: 'lesson_shared', lesson_id: sharedId, from_id: card.id, path: shown, human: clean
  });
  return { ...shared, file, path: shown, scope: 'shared' };
}

function patternPrefix(pattern) {
  const value = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const glob = value.search(/[*?[{]/);
  return glob === -1 ? { prefix: value, exact: true } : { prefix: value.slice(0, glob), exact: false };
}

// Two path patterns meet when, with the glob part cut off, one starts with the other.
export function patternsOverlap(left, right) {
  const [a, b] = [patternPrefix(left), patternPrefix(right)].sort((x, y) => x.prefix.length - y.prefix.length);
  if (!b.prefix.startsWith(a.prefix)) return false;
  if (!a.exact || a.prefix === b.prefix || a.prefix.endsWith('/')) return true;
  return b.prefix[a.prefix.length] === '/';
}

// Older review cards kept raw locators. The card list parser may already have
// split a second line range off from its file at the comma.
function locatorFiles(value, stripAnchor = false) {
  return value.split(/[,，;；、\n]/).map((part) => part.trim())
    .filter((part) => !part.startsWith('acceptance:') && !/^\d+(?:[-:]\d+)?$/.test(part))
    .map((part) => (stripAnchor ? part.split('#')[0] : part).replace(/[:：]\s*\d+(?:[-:]\d+)?$/, '').trim())
    .filter(Boolean);
}

// Resolve a basename only against concrete paths in this package. Never guess
// a directory from a glob or from two different paths with the same name.
function resolveShortName(name, scope) {
  if (/[\\/]/.test(name) || !patternPrefix(name).exact) return name;
  let match;
  for (const file of scope) {
    const { prefix, exact } = patternPrefix(file);
    if (!exact || prefix.endsWith('/') || path.posix.basename(prefix) !== name) continue;
    if (match && match !== prefix) return null;
    match = prefix;
  }
  return match ?? name;
}

export function reviewCardFiles(locator, scope = [], repoDir) {
  const result = new Set();
  if (typeof locator !== 'string' || locator.trim().startsWith('acceptance:')) return [];
  for (const file of locatorFiles(locator, true)) {
    const relative = repoRelativePath(file, repoDir);
    if (!relative || relative === '.') continue;
    const resolved = resolveShortName(relative, scope) ?? relative;
    const directory = path.posix.dirname(resolved);
    result.add(directory === '.' ? resolved : directory + '/**');
  }
  return [...result];
}

export function executorTool(config, instanceId) {
  const cfg = config?.executors?.[instanceId];
  return String(cfg?.tool || cfg?.kind || 'self').toLowerCase();
}

// How a card meets a package: 2 by its scope files, 1 by its tags, 0 not at all.
function packMatch(card, packDef) {
  const files = Array.isArray(packDef?.scope_files) ? packDef.scope_files : [];
  const tags = new Set((packDef?.tags || []).map((tag) => String(tag).toLowerCase()));
  for (const pattern of card.files) {
    for (const name of locatorFiles(pattern)) {
      const resolved = resolveShortName(name, files);
      if (resolved && files.some((file) => patternsOverlap(resolved, file))) return 2;
    }
  }
  return card.tags.some((tag) => tags.has(tag.toLowerCase())) ? 1 : 0;
}

// Active project cards about this package's files or tags: the ones a reviewer should not write again.
export function relatedProjectCards(ctx, packDef) {
  return loadCards(ctx).project.filter((card) => card.status === 'active' && !card.tool && packMatch(card, packDef) > 0);
}

// Cards for one brief: the executor's own tool first, then file matches, then tag matches;
// within a group project cards before shared ones and newer before older. At most five.
export function selectCards(ctx, packDef, { role, instance }) {
  const { project, shared } = loadCards(ctx);
  const tool = executorTool(ctx.config, instance);
  const group = (card) => {
    if (card.tool) return card.tool.toLowerCase() === tool ? 3 : 0;
    return packMatch(card, packDef);
  };
  const number = (card) => Number(card.id.slice(1));
  return [...project, ...shared]
    .filter((card) => card.status === 'active' && card.for.includes(role))
    .map((card) => ({ card, group: group(card) }))
    .filter((entry) => entry.group > 0)
    .sort((x, y) => y.group - x.group || (x.card.scope === y.card.scope ? 0 : x.card.scope === 'project' ? -1 : 1)
      || number(y.card) - number(x.card))
    .slice(0, MAX_SELECTED)
    .map((entry) => entry.card);
}

export function describeCard(card) {
  return {
    id: card.id,
    status: card.status === 'active' ? STATUS.active : `${STATUS.disabled}${card.disabled_reason ? `（${card.disabled_reason}）` : ''}`,
    scope: card.scope === 'project' ? '本项目' : '共用',
    title: card.title,
    path: card.path,
    ...(card.tool && { tool: card.tool }),
    ...(card.suggest_share && card.scope === 'project' && { suggest_share: true })
  };
}

// What this loop did with the lesson book, from the cards on disk and the events of this state directory.
export function summarizeLessons(ctx, events) {
  const all = loadCards(ctx);
  const present = new Set([...all.project, ...all.shared].map(({ id }) => id));
  const removed = new Set(events.filter(({ type }) => type === 'lesson_removed').map(({ lesson_id: id }) => id));
  const sharedFrom = new Map(events.filter(({ type }) => type === 'lesson_shared').map((event) => [event.from_id, event.lesson_id]));
  // A card used before it was shared counts under its shared number.
  const current = (id) => sharedFrom.get(id) ?? id;
  const added = events.filter(({ type, lesson_id: id }) => type === 'lesson_added' && !removed.has(id))
    .map(({ lesson_id: id, title, pack_id: packId, by }) => ({ id, title, pack_id: packId ?? null, by: by ?? null, shared_as: sharedFrom.get(id) ?? null }))
    .filter(({ id, shared_as: sharedAs }) => present.has(id) || sharedAs);
  const used = new Map();
  for (const { type, pack_id: packId, lessons_used: ids } of events) {
    if (type !== 'dispatch_started' || !Array.isArray(ids)) continue;
    const set = used.get(packId) ?? new Set();
    for (const id of ids) set.add(current(id));
    used.set(packId, set);
  }
  return {
    projectRel: all.projectRel,
    sharedDir: displayShared(all.sharedDir),
    project: all.project,
    shared: all.shared,
    active: all.project.filter(({ status }) => status === 'active').length,
    activeShared: all.shared.filter(({ status }) => status === 'active').length,
    added,
    used,
    pendingShare: all.project.filter((card) => card.status === 'active' && card.suggest_share),
    disabled: events.filter(({ type }) => type === 'lesson_disabled').map(({ lesson_id: id, reason }) => ({ id, reason })),
    sharedMoves: events.filter(({ type }) => type === 'lesson_shared').map(({ from_id: from, lesson_id: to }) => ({ from, to })),
    warnings: all.warnings
  };
}

// Old .loop/lessons.json rules are no longer read; say so once while the new folder is still empty.
export function legacyLessonNotice(ctx) {
  if (ctx.state.legacy_lessons_notified) return null;
  const store = readJsonSafe(getStatePaths(ctx.stateDir).lessonsJsonPath);
  const active = (store?.items ?? []).filter((item) => item.status === 'confirmed' || item.status === 'draft'
    || ((item.status === 'OPEN' || item.status === 'CLOSED') && item.rule));
  if (!active.length) return null;
  const { project, projectRel } = loadCards(ctx);
  if (project.length) return null;
  ctx.state.legacy_lessons_notified = true;
  return `旧错题本 .loop/lessons.json 不再使用（里面有 ${active.length} 条），以后的规矩放在 ${projectRel}/ 里一条一张卡片。怎么搬见 CHANGELOG 0.3.0 一节。`;
}
