import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, lstatSync, openSync, readFileSync, readSync, readlinkSync, rmSync } from 'node:fs';
import path from 'node:path';
import { ALLOWED_GATE_REASONS, createGate } from './gate.mjs';
import { isLessonPath } from './lesson-cards.mjs';
import { buildRedactor } from './redact.mjs';
import { scopeMatcher } from './scope-paths.mjs';
import { progressFiles } from './plan-progress.mjs';
import { appendEvent, readEvents, saveState } from './state.mjs';

function git(cwd, args, input) {
  try {
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
      input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true
    });
  } catch {
    return null;
  }
}

const gitPaths = (output) => [...new Set(output.split('\0').filter(Boolean))];

function gitWithIndex(cwd, args, indexFile) {
  try {
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, GIT_INDEX_FILE: indexFile }
    });
  } catch {
    return null;
  }
}

/**
 * The worktree as a commit would store it, written to a tree object through a scratch index so the
 * real index and the worktree stay untouched. Line endings and filters apply exactly as in a commit.
 */
export function snapshotReviewedTree(repoDir, scratchDir, plans) {
  const realIndex = git(repoDir, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])?.trim();
  if (!realIndex) return null;
  const indexFile = path.join(scratchDir, `review-index-${process.pid}-${Date.now()}`);
  try {
    // Starting from the real index keeps files staged on purpose, even ignored ones; a new repository has none.
    if (existsSync(realIndex)) copyFileSync(realIndex, indexFile);
    // The copied index keeps the real one's file times, which can match a same-size edit made in the
    // same second; rehashing every tracked file keeps such an edit from looking unchanged.
    if (gitWithIndex(repoDir, ['add', '--renormalize', '--', '.'], indexFile) === null) return null;
    const progress = progressFiles(repoDir, plans).map(file => ':(literal)' + file);
    const untracked = progress.length ? git(repoDir, ['ls-files', '--others', '-z', '--', ...progress]) : '';
    const exclude = gitPaths(untracked ?? '').map(file => ':(exclude,literal)' + file);
    if (gitWithIndex(repoDir, ['add', '-A', '--', '.', ...exclude], indexFile) === null) return null;
    return gitWithIndex(repoDir, ['write-tree'], indexFile)?.trim() || null;
  } finally {
    rmSync(indexFile, { force: true });
  }
}

function readWorktreeChanges(repoDir) {
  const output = git(repoDir, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  if (output === null) return null;

  // A staged deletion and an untracked replacement can have the same path.
  const entries = new Map(gitPaths(output).map((line) => [line.slice(3).replace(/\/$/, ''), line.slice(0, 2)]));
  return [...entries].map(([file, status]) => ({ path: file, status }));
}

function isSha256Repo(repoDir) {
  try {
    let gitDir = path.join(repoDir, '.git');
    const stat = lstatSync(gitDir, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isFile()) {
      const pointer = readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
      if (!pointer) return false;
      gitDir = path.resolve(repoDir, pointer);
    }
    const cfg = readFileSync(path.join(gitDir, 'config'), 'utf8');
    return /^\s*objectformat\s*=\s*sha256\b/im.test(cfg);
  } catch {
    return false;
  }
}

function hashGitBlobSha1(fullPath, size) {
  const hash = createHash('sha1');
  hash.update(`blob ${size}\0`);
  if (size <= 4 * 1024 * 1024) {
    hash.update(readFileSync(fullPath));
  } else {
    const fd = openSync(fullPath, 'r');
    try {
      const chunk = Buffer.allocUnsafe(256 * 1024);
      let read;
      while ((read = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
        hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
      }
    } finally {
      closeSync(fd);
    }
  }
  return hash.digest('hex');
}

function hashWorktreeChanges(repoDir, changes) {
  const snapshot = Object.fromEntries(changes.map(({ path: file }) => [file, null]));
  const files = [];
  const useNodeSha1 = !isSha256Repo(repoDir);
  try {
    for (const { path: file, status } of changes) {
      if (status.includes('D') && !status.includes('U')) continue;
      const fullPath = path.join(repoDir, file);
      const stat = lstatSync(fullPath, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isFile()) {
        if (useNodeSha1) {
          snapshot[file] = hashGitBlobSha1(fullPath, stat.size);
        } else {
          files.push(file);
        }
      } else if (stat.isSymbolicLink()) {
        // A Git symlink stores the link target's name. Leave the referenced file unread.
        snapshot[file] = createHash('sha256').update(readlinkSync(fullPath, { encoding: 'buffer' })).digest('hex');
      } else if (stat.isDirectory()) {
        // Gitlinks store the nested repository's commit ID.
        const head = git(fullPath, ['rev-parse', '--verify', 'HEAD'])?.trim();
        if (!head) return null;
        snapshot[file] = head;
      } else {
        return null;
      }
    }
  } catch {
    return null;
  }
  if (!files.length) return snapshot;

  // Fallback for SHA-256 Git repositories: --stdin-paths accepts C-quoted names.
  const input = files.map((file) => '"' + file.replace(/["\\\x00-\x1f]/g,
    (char) => '\\' + char.charCodeAt(0).toString(8).padStart(3, '0')) + '"').join('\n') + '\n';
  const hashes = git(repoDir, ['hash-object', '--no-filters', '--stdin-paths'], input)?.trim().split(/\r?\n/);
  if (hashes?.length !== files.length) return null;
  for (const [index, file] of files.entries()) snapshot[file] = hashes[index];
  return snapshot;
}

export function readWorktreeSnapshot(repoDir, files) {
  const changes = readWorktreeChanges(repoDir);
  if (changes === null) return null;
  if (!files) return hashWorktreeChanges(repoDir, changes);

  const byPath = new Map(changes.map((change) => [change.path, change]));
  return hashWorktreeChanges(repoDir, files.map((file) => byPath.get(file) ?? { path: file, status: '' }));
}

function resolveGitDirs(repoDir) {
  let gitDir = path.join(repoDir, '.git');
  const stat = lstatSync(gitDir, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isFile()) {
    const pointer = readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (!pointer) return null;
    gitDir = path.resolve(repoDir, pointer);
  } else if (!stat.isDirectory()) {
    return null;
  }
  let commonDir = gitDir;
  const commonFile = path.join(gitDir, 'commondir');
  if (lstatSync(commonFile, { throwIfNoEntry: false })?.isFile()) {
    const rel = readFileSync(commonFile, 'utf8').trim();
    if (rel) commonDir = path.resolve(gitDir, rel);
  }
  return { gitDir, commonDir };
}

function readGitPositionFast(repoDir) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return undefined;
  try {
    const dirs = resolveGitDirs(repoDir);
    if (!dirs) return undefined;
    const headRaw = readFileSync(path.join(dirs.gitDir, 'HEAD'), 'utf8').trim();
    if (/^[a-f0-9]{40,64}$/i.test(headRaw)) {
      return { head: headRaw.toLowerCase(), branch: null };
    }
    if (!headRaw.startsWith('ref:')) return undefined;
    const refName = headRaw.slice(4).trim();
    if (!refName.startsWith('refs/') || refName.includes('..')) return undefined;
    const branch = refName.startsWith('refs/heads/') ? refName.slice('refs/heads/'.length) : null;
    for (const base of dirs.commonDir === dirs.gitDir ? [dirs.gitDir] : [dirs.gitDir, dirs.commonDir]) {
      const refPath = path.join(base, ...refName.split('/'));
      if (lstatSync(refPath, { throwIfNoEntry: false })?.isFile()) {
        const sha = readFileSync(refPath, 'utf8').trim();
        if (/^[a-f0-9]{40,64}$/i.test(sha)) return { head: sha.toLowerCase(), branch };
      }
    }
    const packedPath = path.join(dirs.commonDir, 'packed-refs');
    if (lstatSync(packedPath, { throwIfNoEntry: false })?.isFile()) {
      const suffix = ' ' + refName;
      for (const line of readFileSync(packedPath, 'utf8').split(/\r?\n/)) {
        if (!line || line[0] === '#' || line[0] === '^') continue;
        if (line.endsWith(suffix)) {
          const sha = line.slice(0, line.length - suffix.length).trim();
          if (/^[a-f0-9]{40,64}$/i.test(sha)) return { head: sha.toLowerCase(), branch };
        }
      }
    }
  } catch {
    // Fall back to git rev-parse on any unusual repository layout.
  }
  return undefined;
}

export function readGitPosition(repoDir) {
  const fast = readGitPositionFast(repoDir);
  if (fast !== undefined) return fast;
  const output = git(repoDir, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD']);
  if (!output) return null;
  const lines = output.trim().split(/\r?\n/);
  const head = lines[0]?.trim();
  if (!head || !/^[a-f0-9]{40,64}$/i.test(head)) return null;
  const sym = lines[1]?.trim() || '';
  const branch = sym.startsWith('refs/heads/') ? sym.slice('refs/heads/'.length) : null;
  return { head, branch };
}

function commitFiles(repoDir, sha) {
  const output = git(repoDir, ['diff-tree', '--root', '--first-parent', '-m', '-r', '--no-renames', '--name-only',
    '--no-commit-id', '-z', sha, '--']);
  return output === null ? null : gitPaths(output);
}

function commitFilesBatch(repoDir, shas) {
  if (!shas.length) return new Map();
  if (shas.length === 1) {
    const files = commitFiles(repoDir, shas[0]);
    return files === null ? null : new Map([[shas[0], files]]);
  }
  const output = git(
    repoDir,
    ['diff-tree', '--stdin', '--root', '--first-parent', '-m', '-r', '--no-renames', '--name-only', '-z', '--format=%x1e%H'],
    shas.join('\n') + '\n'
  );
  if (output === null) return null;
  const bySha = new Map(shas.map((sha) => [sha, []]));
  for (const chunk of output.split('\x1e')) {
    if (!chunk) continue;
    const nul = chunk.indexOf('\0');
    if (nul === -1) continue;
    const sha = chunk.slice(0, nul);
    let rest = chunk.slice(nul + 1);
    if (rest.startsWith('\n')) rest = rest.slice(1);
    const list = bySha.get(sha);
    if (!list) continue;
    const seen = new Set(list);
    for (const file of rest.split('\0')) {
      if (file && !seen.has(file)) {
        seen.add(file);
        list.push(file);
      }
    }
  }
  return bySha;
}

function resolveCommit(repoDir, sha) {
  return git(repoDir, ['rev-parse', '--verify', '--end-of-options', sha + '^{commit}'])?.trim() || null;
}

function scopeFiles(repoDir, packDef, pack) {
  return scopeMatcher(repoDir, [packDef?.scope_files, packDef?.co_change_files]
    .flatMap((files) => Array.isArray(files) ? files : []), pack.approved_out_of_scope);
}

function isArtifact(file) {
  const name = path.posix.basename(file);
  return /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|ico|tiff?|heic|log)$/i.test(name)
    || (/\.md$/i.test(name) && /report|summary|notes|draft|final/i.test(name));
}

function describeStrayArtifacts(ctx, pack, artifacts, committed) {
  if (!artifacts.length) return { stray_files: [] };
  const redactor = buildRedactor(ctx.config?.redaction?.extra_patterns || []);
  return redactor.redactValue({
    stray_files: artifacts.map((change) => ({ ...change, artifact: true })),
    stray_files_notice: committed
      ? '本次提交包含范围外的疑似产物。请核对是否应放到产物目录。'
      : '发现范围外的疑似产物。请在提交前移到产物目录，只暂存本包文件。',
    artifacts_dir: path.join(ctx.paths.artifactsDir, pack.id)
  });
}

function isStatePath(ctx, file) {
  const relative = path.relative(ctx.stateDir, path.resolve(ctx.state.repo_dir, file));
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function hasGitMarker(repoDir) {
  try {
    return Boolean(lstatSync(path.join(repoDir, '.git'), { throwIfNoEntry: false }));
  } catch {
    return false;
  }
}

export function scanOutOfScopeChanges(ctx, pack, packDef) {
  const repoDir = ctx.state.repo_dir;
  const changes = readWorktreeChanges(repoDir);
  const start = pack.start_worktree;
  let notice = start == null ? '开工时没记到工作区快照。' : '';
  if (changes === null) {
    const gitExpected = Boolean(pack.base_commit || start != null || hasGitMarker(repoDir));
    return {
      files: null,
      git_expected: gitExpected,
      notices: {
        worktree_notice: notice + (gitExpected
          ? '当前无法读取 Git 工作区状态，无法确认是否存在越界改动。'
          : '当前无法读取 Git 工作区，已跳过越界检查。')
      }
    };
  }

  const scope = scopeFiles(repoDir, packDef, pack);
  // Lesson cards are written by grow-loop between runs and go into the package's commit.
  const stray = changes.filter(({ path: file }) => !scope.has(file) && !isStatePath(ctx, file) && !isLessonPath(ctx, file));
  const progress = new Set(progressFiles(repoDir, ctx.state.plan_progress));
  const candidates = stray.filter(({ path: file, status }) => !isArtifact(file) && !(status === '??' && progress.has(file)));
  const current = start == null ? null : hashWorktreeChanges(repoDir,
    candidates.filter(({ path: file }) => Object.hasOwn(start, file)));
  if (current === null) {
    notice = (notice || '当前无法读取工作区内容哈希。') + '越界检查只按本包范围判断。';
  }
  const files = current === null ? candidates : candidates.filter(({ path: file }) =>
    !Object.hasOwn(start, file) || start[file] !== current[file]);
  const artifacts = stray.filter(({ path: file }) => isArtifact(file));
  return {
    files,
    notices: {
      ...(notice && { worktree_notice: notice }),
      ...(artifacts.length && describeStrayArtifacts(ctx, pack, artifacts, false))
    }
  };
}

// Files in the commit or in the package's scope whose committed content is not what the reviewer saw:
// changed after the review, or reviewed but left out of the commit.
export function differencesFromReviewed(ctx, pack, packDef, sha, changedFiles) {
  const repoDir = ctx.state.repo_dir;
  const output = git(repoDir, ['diff', '--name-only', '-z', '--no-renames', sha, pack.reviewed_tree, '--']);
  if (output === null) return null;
  const scope = scopeFiles(repoDir, packDef, pack);
  const committed = new Set(changedFiles);
  return gitPaths(output).filter((file) => (committed.has(file) || scope.has(file)) && !isLessonPath(ctx, file));
}

// The lines this package added: changed lines against its start commit, and new untracked files in scope.
export function readPackageAddedLines(ctx, pack, packDef) {
  const repoDir = ctx.state.repo_dir;
  if (!pack.base_commit) return null;
  const diff = git(repoDir, ['-c', 'core.quotePath=false', '-c', 'diff.mnemonicPrefix=false', 'diff', '-U0', '--no-color', '--no-ext-diff',
    '--src-prefix=a/', '--dst-prefix=b/', pack.base_commit, '--']);
  const untracked = git(repoDir, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (diff === null || untracked === null) return null;
  const scope = scopeFiles(repoDir, packDef, pack);
  const lines = new Set();
  let file = null;
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      file = null;
      inHunk = false;
    } else if (!inHunk && line.startsWith('+++ ')) {
      // Git ends the name of a path with spaces with a tab.
      const target = line.slice(4).replace(/\t$/, '').replace(/^"(.*)"$/, '$1');
      file = target === '/dev/null' ? null : target.replace(/^b\//, '');
    } else if (line.startsWith('@@')) {
      inHunk = true;
    } else if (inHunk && line.startsWith('+') && file && scope.has(file) && line.slice(1).trim()) {
      lines.add(line.slice(1).trim());
    }
  }
  for (const file of gitPaths(untracked).filter((name) => scope.has(name))) {
    try {
      for (const line of readFileSync(path.join(repoDir, file), 'utf8').split(/\r?\n/)) if (line.trim()) lines.add(line.trim());
    } catch {
      // An unreadable file adds no lines.
    }
  }
  return lines;
}

export function existedAtCommit(repoDir, commit, file) {
  return git(repoDir, ['cat-file', '-e', `${commit}:${file}`]) !== null;
}

export function scanCommitScope(ctx, pack, packDef, changedFiles) {
  const scope = scopeFiles(ctx.state.repo_dir, packDef, pack);
  const stray = (changedFiles ?? []).filter((file) => !scope.has(file) && !isLessonPath(ctx, file));
  const files = stray.filter((file) => !isArtifact(file));
  const artifacts = stray.filter(isArtifact).map((file) => ({ path: file, status: 'committed' }));
  return { files, notices: describeStrayArtifacts(ctx, pack, artifacts, true) };
}

export function readGitHeadCommit(repoDir) {
  const output = git(repoDir, ['show', '--shortstat', '--format=%H%x00%s', 'HEAD']);
  if (!output) return null;
  const nl = output.indexOf('\n');
  const header = nl === -1 ? output : output.slice(0, nl);
  const nul = header.indexOf('\0');
  if (nul === -1) return null;
  const sha = header.slice(0, nul).trim();
  const message = header.slice(nul + 1).trim();
  if (!/^[a-f0-9]{40,64}$/i.test(sha)) return null;
  const stat = nl === -1 ? '' : output.slice(nl + 1);
  return {
    sha, message,
    files: Number(stat.match(/(\d+)\s+files?\s+changed/)?.[1] || 0),
    insertions: Number(stat.match(/(\d+)\s+insertions?\(\+\)/)?.[1] || 0),
    deletions: Number(stat.match(/(\d+)\s+deletions?\(-\)/)?.[1] || 0)
  };
}

export function readCommitFiles(repoDir, sha) {
  const fullSha = /^[a-f0-9]{40,64}$/i.test(sha) ? sha : resolveCommit(repoDir, sha);
  return fullSha ? commitFiles(repoDir, fullSha) : null;
}

function skipped(message) {
  return { status: 'skipped', message };
}

export function checkExternalCommits(ctx, pack, packDef, recordingSha) {
  if (pack.gate?.reason === ALLOWED_GATE_REASONS.EXTERNAL_COMMIT) return { status: 'blocked' };
  const { state, stateDir, config, paths } = ctx;
  const repoDir = state.repo_dir;
  const position = readGitPosition(repoDir);
  if (!position) return skipped('跳过 Git 检查。Git 不可用、当前目录不是 Git 仓库，或仓库还没有 HEAD。');
  const { head, branch } = position;
  if (!pack.base_commit) {
    if (pack.started_at) {
      pack.base_commit = head;
      pack.base_branch = branch;
      pack.start_worktree ??= readWorktreeSnapshot(repoDir);
      saveState(stateDir, state);
    }
    return skipped('包开工时没有可用的 Git 基线。后续检查从当前 HEAD 起算。');
  }

  const branchChanged = pack.base_branch !== undefined && pack.base_branch !== branch;
  let external = [];
  let completedCommits = null;
  if (pack.base_commit !== head) {
    const range = git(repoDir, ['rev-list', '--reverse', pack.base_commit + '..' + head, '--']);
    if (range === null) return skipped('Git 无法读取包的基线到 HEAD 之间的提交。已跳过本次检查。');
    completedCommits = Object.values(state.packs)
      .filter((item) => item.status === 'COMMITTED' && item.commit?.sha)
      .map(({ commit }) => commit);
    const known = new Set([...completedCommits.map(({ sha }) => sha), recordingSha].filter(Boolean)
      .map((sha) => /^[a-f0-9]{40,64}$/i.test(sha) ? sha.toLowerCase() : resolveCommit(repoDir, sha)));
    external = range.trim().split(/\s+/).filter((sha) => sha && !known.has(sha));
  }
  if (!external.length && !branchChanged) return null;
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const details = redactor.redactValue({ base_commit: pack.base_commit, head, base_branch: pack.base_branch, branch });
  if (!external.length) return { status: 'notice', message: '当前分支与开工分支不同。', ...details };

  const missingCompleted = completedCommits.filter((commit) => !commit.changed_files);
  const resolvedMissing = missingCompleted.map((commit) =>
    /^[a-f0-9]{40,64}$/i.test(commit.sha) ? commit.sha : resolveCommit(repoDir, commit.sha)
  ).filter(Boolean);
  const batched = commitFilesBatch(repoDir, [...new Set([...external, ...resolvedMissing])]);
  if (!batched) {
    return skipped('Git 无法列出外部提交改动的文件。已跳过本次检查。');
  }
  const commits = external.map((sha) => ({ sha, files: batched.get(sha) ?? [] }));

  const protectedFiles = scopeFiles(repoDir, packDef, pack);
  const completedFiles = new Set();
  for (const commit of completedCommits) {
    const files = commit.changed_files ?? batched.get(commit.sha) ?? readCommitFiles(repoDir, commit.sha);
    for (const file of files ?? []) completedFiles.add(file);
  }
  const conflictingFiles = [...new Set(commits.flatMap(({ files }) =>
    files.filter((file) => protectedFiles.has(file) || completedFiles.has(file))))];
  if (conflictingFiles.length) {
    pack.gate = {
      ...createGate(ALLOWED_GATE_REASONS.EXTERNAL_COMMIT, '外部提交改动了本包范围或已完成包的文件。请核对后选择放行或终止。'),
      ...details,
      external_commits: redactor.redactValue(commits),
      conflicting_files: redactor.redactValue(conflictingFiles),
      resume_status: pack.status,
      ...(pack.gate && { prior_gate: pack.gate })
    };
    pack.status = 'PAUSED_FOR_HUMAN';
    saveState(stateDir, state);
    appendEvent(stateDir, config, {
      type: 'gate_paused', pack_id: pack.id, gate_reason: pack.gate.reason, summary: pack.gate.summary,
      ...details, external_commits: commits, conflicting_files: conflictingFiles
    });
    return { status: 'blocked' };
  }

  const warned = new Set(readEvents(paths.eventsPath).filter(({ type }) => type === 'external_commits_noticed')
    .flatMap((event) => event.commits.map(({ sha }) => sha)));
  const fresh = commits.filter(({ sha }) => !warned.has(sha));
  if (!fresh.length) return null;
  const notice = { status: 'notice', message: '发现外部提交，改动范围与本包及已完成包无交集，继续执行。',
    ...details, commits: redactor.redactValue(fresh) };
  appendEvent(stateDir, config, { type: 'external_commits_noticed', pack_id: pack.id, ...notice });
  return notice;
}
