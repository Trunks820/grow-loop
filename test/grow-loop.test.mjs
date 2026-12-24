import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  appendEvent,
  createInitialState,
  ensureGitignoreEntry,
  getStatePaths,
  loadWorkspace,
  readEvents,
  readJsonSafe,
  resolveStateDir,
  saveState,
  syncManifestIntoState,
  writeJsonAtomic,
  writeManifestWithReason
} from '../src/state.mjs';
import { dependencyGraph, describeBlockedPacks, selectActivePack, validateDependencies } from '../src/schedule.mjs';
import { packNeeds, readHandoff } from '../src/handoff.mjs';
import {
  buildNextDirective,
  recordCommitOutcome,
  recordImplementOutcome,
  recordReviewOutcome,
  priorReviewItems,
  recordVerifyOutcome,
  resumeFromGate,
  startOrAdvanceActivePack
} from '../src/router.mjs';
import { ALLOWED_GATE_REASONS, checkApprovalEnvelope } from '../src/gate.mjs';
import { buildQuestion } from '../src/shell-api.mjs';
import { packAcceptance } from '../src/acceptance.mjs';
import { addProjectCard, deleteProjectCard, loadCards, parseCard, patternsOverlap, selectCards, summarizeLessons } from '../src/lesson-cards.mjs';
import { buildTaskPrompt, parseBlockedParts, parseCompletionNote, parseImplementBlockedReason, taskBriefWarnings } from '../src/task-builder.mjs';
import { buildRedactor } from '../src/redact.mjs';
import { generateEvidencePack } from '../src/evidence.mjs';
import { classifyInfraError, describeToolFailure, reportsToolProblem, resolveExecutable, runAdapterProcess } from '../src/adapters/base.mjs';
import { codexAdapter } from '../src/adapters/codex.mjs';
import { executorForPhase } from '../src/dispatch-policy.mjs';
import { getAdapter } from '../src/adapters/index.mjs';
import { getVerificationCommands } from '../src/verify.mjs';
import { parseReviewReport } from '../src/review-report.mjs';
import { scanReferences } from '../src/ref-scan.mjs';
import { readGitHeadCommit, readGitPosition } from '../src/git-watch.mjs';
import { probeAllInstances, probeLocalReview } from '../src/probe.mjs';
import { identifyHost, nearestAiTool } from '../src/host.mjs';
import { localReviewDecision, reviewerConfigProblem } from '../src/reviewer.mjs';
import { hasGlob, repoRelativePath, scopeMatcher } from '../src/scope-paths.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'grow-loop.mjs');
// Shared lesson cards and settings go to a throwaway home, never the real ~/.grow-loop.
process.env.GROW_LOOP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'grow-loop-home-'));
process.env.GROW_HOME = path.join(process.env.GROW_LOOP_HOME, 'workspace-home');
delete process.env.GROW_LOOP_STATE_DIR;
process.on('exit', () => fs.rmSync(process.env.GROW_LOOP_HOME, { recursive: true, force: true }));

test('documented grow-loop commands and options exist on the CLI', () => {
  const help = execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
  const commands = new Map();
  for (const [, command, subcommand, options] of help.matchAll(/^  grow-loop ([a-z][a-z-]*)(?: +([a-z][a-z-]*)(?= |$))?(.*)$/gm)) {
    const key = subcommand ? `${command} ${subcommand}` : command;
    const known = commands.get(key) ?? new Set();
    for (const flag of options.match(/--[a-z][a-z0-9-]*/g) ?? []) known.add(flag);
    commands.set(key, known);
  }

  // The help line for record is abbreviated. Read the options from each actual branch.
  const source = fs.readFileSync(CLI_PATH, 'utf8');
  const recordHandler = source.match(/^function cmdRecord\(sub, flags\) \{[\s\S]*?^\}/m)[0];
  for (const [, subcommand, body] of recordHandler.matchAll(/^  if \(sub === '([a-z]+)'\) \{([\s\S]*?)^  \}/gm)) {
    const command = `record ${subcommand}`;
    const options = commands.get(command) ?? new Set();
    for (const [, property, bracket, inCheck] of body.matchAll(/\bflags(?:\.([a-z-]+)\b|\['([a-z-]+)'\])|'([a-z-]+)' in flags\b/g)) {
      options.add(`--${property ?? bracket ?? inCheck}`);
    }
    commands.set(command, options);
  }
  commands.delete('record');
  if (/\bcmd === 'help'/.test(source)) commands.set('help', new Set());

  const docs = ['README.md', 'SKILL.md', ...fs.readdirSync(path.join(PKG_ROOT, 'docs'))
    .filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`)];
  const invocation = /^\s*(?:[$&]\s+)?(?:grow-loop|node\s+(?:"[^"\r\n]*\bgrow-loop\.mjs"|'[^'\r\n]*\bgrow-loop\.mjs'|(?:[^\s"']*[\\/])?grow-loop\.mjs|<GROW_LOOP_BIN>))(?=\s|$)/;
  const globalOptions = new Set(['--repo', '--state-dir', '--help', '--h']);
  const problems = [];
  for (const doc of docs) {
    const lines = fs.readFileSync(path.join(PKG_ROOT, doc), 'utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const location = `${doc}:${index + 1}`;
      let line = lines[index];
      while (invocation.test(line) && /[\\`]\s*$/.test(line) && index + 1 < lines.length) {
        line = `${line.replace(/[\\`]\s*$/, '')} ${lines[++index].trimStart()}`;
      }
      const examples = [line, ...Array.from(line.matchAll(/`+([^`]+)`+/g), ([, code]) => code)];
      for (const example of examples.filter((value) => invocation.test(value))) {
        const args = example.replace(invocation, '').trim();
        const [, command, subcommand] = args.match(/^([\w-]+)(?:\s+([\w-]+))?/) ?? [];
        if (!command) continue; // Bare CLI name or a placeholder such as <command>.
        const key = ['pack', 'todo', 'lesson', 'record', 'review', 'agents'].includes(command) ? `${command} ${subcommand ?? ''}`.trim() : command;
        const options = commands.get(command.startsWith('--') ? 'help' : key);
        if (!options) {
          problems.push(`${location} unknown command: grow-loop ${key}`);
          continue;
        }
        // Keep quoted values together so text such as "retry --later" is not an option.
        const tokens = args.match(/"(?:\\.|[^"\\])*"|'[^']*'|<[^>]+>|[^\s"'<>]+/g) ?? [];
        // Agent arguments after the explicit separator belong to the registered program.
        if (key === 'agents add' && tokens.includes('--')) tokens.splice(tokens.indexOf('--'));
        const optionNames = tokens.map((token) => token.match(/^\[?(--[^=\]]+)/)?.[1]).filter(Boolean);
        for (const option of optionNames) {
          if (!globalOptions.has(option) && !options.has(option)) {
            problems.push(`${location} unknown option for grow-loop ${key}: ${option}`);
          }
        }
      }
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

function makeTempDir(prefix = 'grow-loop-test-') {
  // Windows runners may expose TEMP as an 8.3 alias. Use the real fixture path
  // so the log-retention checks can still reject redirected workspaces.
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function runCli(args, cwd) {
  const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
    cwd: cwd || PKG_ROOT,
    encoding: 'utf8',
    env: { ...process.env, GROW_LOOP_STATE_DIR: '' }
  });
  return JSON.parse(stdout);
}

function runCliFailure(args, cwd) {
  try {
    execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd: cwd || PKG_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GROW_LOOP_STATE_DIR: '' }
    });
  } catch (err) {
    return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
  throw new Error(`Expected CLI failure for: ${args.join(' ')}`);
}

function shellQuote(p) {
  return JSON.stringify(p);
}

function fixtureGit(repoDir, ...args) {
  return execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args
  ], { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixtureCommit(repoDir, message, ...files) {
  fixtureGit(repoDir, 'add', '--', ...files);
  fixtureGit(repoDir, 'commit', '--no-gpg-sign', '-m', message);
  return fixtureGit(repoDir, 'rev-parse', 'HEAD');
}

// A package needs a goal, scope and acceptance criteria before it starts. Fixtures for other rules
// get placeholders. The placeholder scope file is never created, so real changes stay out of scope.
function startablePack(pack) {
  return {
    goal: pack.title ?? pack.id,
    ...(!pack.handoff && { scope_files: ['fixture-scope.txt'] }),
    acceptance_criteria: ['Fixture acceptance'],
    ...pack
  };
}

// A reviewer must not be the coordinator and needs a model, so the fixture reviewer is an external CLI.
const FIXTURE_REVIEWER = { kind: 'custom-cmd', label: 'Reviewer Mock', executable: process.execPath, model: 'reviewer-mock-model' };

function useFixtureReviewer(cfg) {
  cfg.executors = { ...cfg.executors, 'fixture-reviewer': FIXTURE_REVIEWER };
  cfg.routing = { ...cfg.routing, reviewer: 'fixture-reviewer' };
  return cfg;
}

const REVIEW_REPORTS = fs.mkdtempSync(path.join(os.tmpdir(), 'grow-loop-reports-'));
process.on('exit', () => fs.rmSync(REVIEW_REPORTS, { recursive: true, force: true }));
let reviewReportCount = 0;

// Record a review the supported way: a report from a qualifying reviewer with a result for AC1.
function reviewArgs(verdict, findings = [], reviewer = 'reviewer-cli', acceptance, prior) {
  const file = path.join(REVIEW_REPORTS, `review-${++reviewReportCount}.md`);
  fs.writeFileSync(file, reviewMarkdown(verdict, findings, acceptance, prior));
  return ['record', 'review', '--report', file, '--reviewer', reviewer];
}

function setupCtx(packs, configOverrides = {}) {
  const repoDir = makeTempDir('grow-loop-repo-');
  // These fixtures exercise existing repository-local workspaces and team cards.
  const stateDir = resolveStateDir(repoDir, '.loop');
  const baseProfile = JSON.parse(
    fs.readFileSync(path.join(PKG_ROOT, 'profiles', 'standard-test.json'), 'utf8')
  );
  const config = {
    ...baseProfile,
    lessons: { project_dir: 'loop-lessons' },
    ...configOverrides,
    routing: { ...baseProfile.routing, ...(configOverrides.routing || {}) },
    budgets: { ...baseProfile.budgets, ...(configOverrides.budgets || {}) },
    review: { ...baseProfile.review, ...(configOverrides.review || {}) },
    blast_radius: { ...baseProfile.blast_radius, ...(configOverrides.blast_radius || {}) },
    executors: {
      self: { kind: 'self', label: 'Host Harness' },
      'tier1-cli': { kind: 'self', label: 'Tier1 Mock', fallback_instance: 'tier1-backup' },
      'tier1-backup': { kind: 'self', label: 'Tier1 Fallback' },
      'tier2-cli': { kind: 'self', label: 'Tier2 Mock' },
      'reviewer-cli': FIXTURE_REVIEWER,
      ...(configOverrides.executors || {})
    }
  };
  if (!configOverrides.routing) {
    config.routing.tier1 = 'tier1-cli';
    config.routing.tier2 = 'tier2-cli';
    config.routing.reviewer = 'reviewer-cli';
  }
  const manifest = { project: 'unit-test-proj', packs: packs.map(startablePack) };
  fs.mkdirSync(stateDir, { recursive: true });
  writeJsonAtomic(path.join(stateDir, 'config.json'), config);
  writeJsonAtomic(path.join(stateDir, 'manifest.json'), manifest);
  const state = createInitialState(repoDir, stateDir, config.profile, manifest);
  saveState(stateDir, state);
  return { repoDir, stateDir, ctx: loadWorkspace(repoDir, stateDir) };
}

test('explicit repository-local state supports .gitignore, while external --state-dir leaves repo untouched', () => {
  const repoDir = makeTempDir('grow-loop-gi-');
  const externalStateDir = makeTempDir('grow-loop-ext-');
  try {
    const defaultDir = resolveStateDir(repoDir, '.loop');
    assert.equal(defaultDir, path.join(repoDir, '.loop'));

    const res1 = ensureGitignoreEntry(repoDir, defaultDir);
    assert.equal(res1.updated, true);
    assert.equal(res1.entry, '.loop/');
    const giContent = fs.readFileSync(path.join(repoDir, '.gitignore'), 'utf8');
    assert.match(giContent, /^\.loop\/$/m);

    // Idempotent second call
    const res2 = ensureGitignoreEntry(repoDir, defaultDir);
    assert.equal(res2.updated, false);
    assert.equal(res2.reason, 'already_ignored');

    // External state dir never touches repo .gitignore
    const repo2 = makeTempDir('grow-loop-gi2-');
    const resExt = ensureGitignoreEntry(repo2, externalStateDir);
    assert.equal(resExt.updated, false);
    assert.equal(resExt.reason, 'external_state_dir');
    assert.equal(fs.existsSync(path.join(repo2, '.gitignore')), false);
    fs.rmSync(repo2, { recursive: true, force: true });
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(externalStateDir, { recursive: true, force: true });
  }
});

test('new worktrees isolate state and personal cards, preserve team cards and reject ambiguous resumes', t => {
  const base = makeTempDir('grow-worktrees-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dirs = ['one', 'two'].map(name => path.join(base, name, 'same'));
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
  const [one, two] = dirs;
  const a = runCli(['init'], one);
  const b = runCli(['init'], two);
  assert.notEqual(a.state_dir, b.state_dir);
  assert.ok(a.state_dir.startsWith(path.resolve(process.env.GROW_HOME) + path.sep));
  const add = ['lesson', 'add', '--title', '保留原值', '--do', '检查旧数据', '--why', '兼容', '--tags', 'ui', '--human', '记住'];
  runCli(add, one);
  assert.equal(runCli(['lesson', 'list'], one).project.length, 1);
  assert.equal(runCli(['lesson', 'list'], two).project.length, 0);
  assert.deepEqual(fs.readdirSync(one), []);
  fs.mkdirSync(path.join(two, 'loop-lessons'));
  runCli(add, two);
  assert.equal(fs.readdirSync(path.join(two, 'loop-lessons')).length, 1);
  assert.match(runCliFailure(['init', '--force', '--state-dir', a.state_dir], two).stderr, /does not match/);
  runCli(['init', '--state-dir', '.loop', '--no-gitignore'], one);
  assert.match(runCliFailure(['status'], one).stderr, /--state-dir/);
  assert.equal(runCli(['status', '--state-dir', '.loop'], one).loop_status, 'IDLE');
});

test('concurrent CLI writes preserve both todo entries in the external workspace', async t => {
  const dir = makeTempDir('grow-lock-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'plan.json');
  writeJsonAtomic(input, { packs: [startablePack({ id: 'W1' })] });
  const init = runCli(['init', '--manifest', input], dir);
  await Promise.all(['first', 'second'].map(text => promisify(execFile)(process.execPath,
    [CLI_PATH, 'todo', 'add', '--pack', 'W1', '--text', text, '--reason', 'remember'], { cwd: dir })));
  assert.deepEqual(readJsonSafe(init.files.state).todos.map(todo => todo.content).sort(), ['first', 'second']);
});

test('shared handoff answers survive restart without accepting a different question or external operation', t => {
  const dir = makeTempDir('grow-handoff-scope-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'input.json');
  const packs = ['W7', 'W8', 'W9'].map(id => startablePack({
    id, title: id, tags: ['app'], risk: 'low', depends_on: [],
    open_questions: ['是否显示姓名？', '是否展示名次？'], open_question_ids: ['Q1', 'Q2']
  }));
  packs[0].open_questions.unshift('保留旧布局？');
  packs[0].open_question_ids.unshift('local');
  packs[1].open_question_ids.reverse();
  packs[1].open_questions.reverse();
  packs[1].external_effects = ['对外通知'];
  packs[2].open_question_ids = ['other', 'Q2'];
  packs[2].open_questions[1] = '是否显示历史名次？';
  writeJsonAtomic(file, { project: 'ranking', upstream_source: 'session s / revision 1', packs });
  const cli = (...args) => runCli(args, dir);
  const init = cli('init', '--handoff', file);
  const manifest = readJsonSafe(init.files.manifest);
  for (const pack of manifest.packs) pack.risk = 'low';
  writeJsonAtomic(init.files.manifest, manifest);
  cli('manifest-ack', '--reason', 'fill risk');
  const answer = decision => cli('resume', '--action', 'approve', '--decision', decision);
  assert.deepEqual(cli('next').gate.questions, ['保留旧布局？']);
  assert.deepEqual(answer('保留').next.gate.question_scope.pack_ids, ['W7', 'W8']);
  assert.match(cli('status', '--format', 'shell').question.body, /W7、W8/);
  assert.equal(answer('第一项否，第二项是').next.action, 'IMPLEMENT');
  recordCommitOutcome(loadWorkspace(dir), { sha: 'abc123' });
  assert.equal(cli('next').gate.reason, 'EXTERNAL_EFFECT');
  assert.equal(answer('同意通知').next.action, 'IMPLEMENT');
  const ctx = loadWorkspace(dir);
  const [copy] = ctx.state.packs.W8.reused_answers;
  assert.deepEqual(copy.questions, ['是否显示姓名？', '是否展示名次？']);
  assert.equal(copy.decision, '第一项否，第二项是');
  assert.equal(copy.from_pack, 'W7');
  recordCommitOutcome(ctx, { sha: 'def456' });
  assert.deepEqual(cli('next').gate.questions, packs[2].open_questions);
});

test('restoring old wording after a revision never resurrects the decision of a committed pack', t => {
  const dir = makeTempDir('grow-revised-answer-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const handoff = path.join(dir, 'plan.json');
  const packs = ['A', 'B'].map(id => startablePack({
    id, title: id, tags: ['ui'], open_questions: ['沿用旧布局？'], open_question_ids: ['Q1']
  }));
  writeJsonAtomic(handoff, { project: 'ui', upstream_source: 'session s', packs });
  const cli = (...args) => runCli(args, dir);
  const init = cli('init', '--handoff', handoff);
  const plan = readJsonSafe(init.files.manifest);
  function update() {
    writeJsonAtomic(init.files.manifest, plan);
    cli('manifest-ack', '--reason', 'approved update');
  }
  for (const p of plan.packs) p.risk = 'low';
  update();
  assert.equal(cli('next').gate.reason, 'AMBIGUITY');
  cli('resume', '--action', 'approve', '--decision', '是');
  recordCommitOutcome(loadWorkspace(dir), { sha: 'fixture-A' });
  plan.packs[1].open_questions[0] = '改用新布局？';
  update();
  plan.packs[1].open_questions[0] = '沿用旧布局？';
  update();
  assert.equal(cli('next').gate.reason, 'AMBIGUITY');
  assert.ok(readJsonSafe(init.files.state).packs.A.decisions.some(d => d.superseded && d.decision === '是'));
});

test('log retention preserves evidence, active runs and replaced files; dry run never deletes', t => {
  const { repoDir, ctx } = setupCtx([{ id: 'W' }], {
    executors: { 'tier1-cli': { kind: 'custom-cmd', executable: process.execPath, args: ['-e',
      "console.log('## 原因\\n演练\\n## 怎么解决的\\n完成\\n## 怎么验证的\\n运行检查'); console.error('diagnostics')"] },
      'reviewer-cli': { ...FIXTURE_REVIEWER, executable: 'fixture-independent-review' } },
    verification: { commands: [shellQuote(process.execPath) + ' --version'] }
  });
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  const cli = (...args) => runCli(args, repoDir);
  assert.equal(cli('next').action, 'IMPLEMENT');
  const failedCfg = structuredClone(ctx.config);
  failedCfg.executors['tier1-cli'].args = ['-e', "console.log('expected fixture failure'); process.exitCode = 1"];
  writeJsonAtomic(ctx.paths.configPath, failedCfg);
  const failed = cli('dispatch', '--stage', 'implement');
  assert.equal(failed.transition.outcome, 'repair_tier1');
  const failedLog = path.join(failed.run_dir, 'stdout.log');
  const emptyLog = path.join(failed.run_dir, 'stderr.log');
  assert.ok(fs.existsSync(emptyLog));
  writeJsonAtomic(ctx.paths.configPath, ctx.config);
  const run = cli('dispatch', '--stage', 'implement');
  assert.equal(run.transition.outcome, 'ready_for_verify');
  const stream = path.join(run.run_dir, 'stdout.log');
  const changed = path.join(run.run_dir, 'stderr.log');
  fs.appendFileSync(changed, 'edited after dispatch');
  assert.equal(cli('gc', '--dry-run').reason, 'workspace_not_complete');
  const verify = cli('verify');
  assert.equal(verify.passed, true);
  const verified = path.join(verify.run_dir, 'cmd-1', 'stdout.log');
  assert.equal(cli(...reviewArgs('pass')).outcome, 'review_passed');
  recordCommitOutcome(loadWorkspace(repoDir), { sha: 'abc123' });
  const { statePath, eventsPath, evidenceMdPath } = ctx.paths;
  const state = readJsonSafe(statePath);
  const events = readEvents(eventsPath);
  assert.ok(events.some(e => e.type === 'log_retention_recorded'));
  // Simulate an older completed delivery without touching the log content or timestamps.
  const then = new Date(Date.now() - 35 * 86400000).toISOString();
  state.created_at = state.packs.W.completed_at = then;
  writeJsonAtomic(statePath, state);
  for (const e of events) {
    e.ts = then;
    if (e.type === 'log_retention_recorded') e.workspace = then;
  }
  const saveEvents = list => fs.writeFileSync(eventsPath, list.map(e => JSON.stringify(e) + '\n').join(''));
  saveEvents(events);
  cli('evidence');
  assert.equal(fs.existsSync(emptyLog), false);
  assert.equal(cli('gc', '--dry-run').bytes, 0);
  const history = readEvents(eventsPath);
  const receipt = history.find(e => e.type === 'logs_delivered');
  assert.ok(receipt);
  receipt.ts = new Date(Date.now() - 9 * 86400000).toISOString();
  saveEvents(history);
  const evidence = fs.readFileSync(evidenceMdPath, 'utf8');
  fs.appendFileSync(evidenceMdPath, '\n' + stream);
  assert.equal(cli('gc', '--logs-only').deleted, 0);
  fs.writeFileSync(evidenceMdPath, evidence);
  const dry = cli('gc', '--dry-run');
  assert.deepEqual(dry.candidates, [path.relative(ctx.stateDir, stream)]);
  assert.equal(dry.bytes, fs.statSync(stream).size);
  assert.equal(cli('gc', '--logs-only').deleted, 1);
  assert.equal(fs.existsSync(stream), false);
  assert.equal(cli('gc', '--logs-only').deleted, 0);
  assert.ok(fs.existsSync(failedLog));
  receipt.ts = then;
  saveEvents(history);
  const earlierBrief = path.join(run.run_dir, 'task.md');
  const original = fs.readFileSync(earlierBrief, 'utf8');
  fs.appendFileSync(earlierBrief, '\n' + failedLog);
  assert.equal(cli('gc', '--logs-only').deleted, 0);
  fs.writeFileSync(earlierBrief, original);
  assert.equal(cli('gc', '--logs-only').deleted, 1);
  assert.equal(fs.existsSync(failedLog), false);
  for (const file of [changed, verified, 'task.md', 'result.json', 'final.md']) {
    assert.ok(fs.existsSync(path.resolve(run.run_dir, file)), file);
  }
  assert.equal(fs.readFileSync(evidenceMdPath, 'utf8'), evidence);
});

test('a missing run guide never stops two normal packages or silently changes verification into human acceptance', t => {
  const dir = makeTempDir('grow-ordinary-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const handoff = path.join(dir, 'input.json');
  const packs = ['W7', 'W8'].map(id => startablePack({
    id, title: id, tags: ['app'], depends_on: id === 'W8' ? ['W7'] : [],
    open_questions: [], external_effects: [],
    acceptance_criteria: ['AC1 · 静态验证，运行方式待核实', 'AC2 · 手势体验'],
    acceptance_details: [{ id: 'AC1', checker: 'ai', evidence: ['output'] }, { id: 'AC2', checker: 'human', evidence: [] }]
  }));
  writeJsonAtomic(handoff, { project: 'app', upstream_source: 'test', packs });
  const cli = (...args) => runCli(args, dir);
  const init = cli('init', '--handoff', handoff);
  const manifest = readJsonSafe(init.files.manifest);
  for (const p of manifest.packs) p.risk = 'low';
  writeJsonAtomic(init.files.manifest, manifest);
  cli('manifest-ack', '--reason', 'fill risk from project');
  const config = useFixtureReviewer(readJsonSafe(init.files.config));
  config.routing.tier1 = 'self';
  config.executors.self = { kind: 'self' };
  config.verification.commands = [shellQuote(process.execPath) + ' --version'];
  writeJsonAtomic(init.files.config, config);
  for (const { id } of packs) {
    const next = cli('next');
    assert.equal(next.pack_id, id);
    assert.equal(next.action, 'IMPLEMENT');
    assert.deepEqual(packAcceptance(manifest.packs.find(p => p.id === id)).map(a => a.checker), ['ai', 'human']);
    cli('record', 'implement', '--passed');
    assert.equal(cli('verify').passed, true);
    assert.equal(cli(...reviewArgs('pass', [], 'fixture-reviewer')).outcome, 'review_passed');
    recordCommitOutcome(loadWorkspace(dir), { sha: id + '-fixture' });
  }
  assert.equal(cli('next').action, 'COMPLETED');
  assert.equal(readEvents(getStatePaths(init.state_dir).eventsPath).filter(e => e.type === 'gate_paused').length, 0);
});

test('a changed decision invalidates the old approval even after implementation', t => {
  const { repoDir, ctx } = setupCtx([{ id: 'W7', open_questions: ['仅本人可见？'] }]);
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  const cli = (...args) => runCli(args, repoDir);
  assert.equal(cli('next').gate.reason, 'AMBIGUITY');
  cli('resume', '--action', 'approve', '--decision', '仅本人可见');
  cli('record', 'implement', '--passed');
  cli('record', 'verify', '--passed', '--allow-self-report');
  assert.equal(cli(...reviewArgs('pass')).outcome, 'review_passed');
  const manifest = readJsonSafe(ctx.paths.manifestPath);
  manifest.packs[0].open_questions = ['是否允许管理员查看？'];
  writeJsonAtomic(ctx.paths.manifestPath, manifest);
  cli('manifest-ack', '--reason', 'new visibility decision');
  assert.equal(cli('next').gate.reason, 'AMBIGUITY');
  cli('resume', '--action', 'approve', '--decision', '允许管理员查看');
  assert.equal(cli('next').action, 'VERIFY');
  assert.ok(!readJsonSafe(ctx.paths.statePath).packs.W7.passed_by);
});

test('init without a manifest starts empty and preserves existing files unless forced', () => {
  const repoDir = makeTempDir('grow-loop-init-');
  try {
    const importPath = path.join(repoDir, 'source.json');
    writeJsonAtomic(importPath, { packs: [{ id: 'FIRST' }, { id: 'FIRST' }] });
    const invalid = runCliFailure(['init', '--manifest', 'source.json'], repoDir);
    assert.match(invalid.stderr, /unique non-empty string id/);
    writeJsonAtomic(importPath, null);
    const invalidShape = runCliFailure(['init', '--manifest', 'source.json'], repoDir);
    assert.match(invalidShape.stderr, /manifest must be a JSON object with a packs array/i);
    assert.equal(fs.existsSync(path.join(repoDir, '.loop')), false);

    const init = runCli(['init', '--no-gitignore'], repoDir);
    const paths = getStatePaths(init.state_dir);
    assert.deepEqual(Object.keys(init).sort(), ['files', 'gitignore', 'next_steps', 'ok', 'profile', 'repo_dir', 'state_dir']);
    assert.deepEqual(init.files, { config: paths.configPath, manifest: paths.manifestPath, state: paths.statePath });
    assert.equal(init.gitignore.reason, 'skipped_by_flag');
    assert.equal(fs.existsSync(path.join(repoDir, '.gitignore')), false);
    assert.deepEqual(readJsonSafe(paths.manifestPath).packs, []);
    assert.deepEqual(readJsonSafe(paths.manifestPath), readJsonSafe(paths.manifestSnapshotPath));
    const idle = runCli(['status'], repoDir);
    assert.equal(idle.loop_status, 'IDLE');
    assert.equal(idle.active_pack_id, null);
    assert.deepEqual(idle.packs, []);

    const manifest = { project: 'real-project', packs: [{ id: 'FIRST', title: 'First work package' }] };
    writeJsonAtomic(importPath, manifest);
    const preserved = [paths.configPath, paths.manifestPath, paths.statePath, paths.manifestSnapshotPath];
    const original = preserved.map((file) => fs.readFileSync(file, 'utf8'));
    runCli(['init', '--profile', 'live-smoke'], repoDir);
    assert.deepEqual(preserved.map((file) => fs.readFileSync(file, 'utf8')), original);

    const eventsBefore = fs.readFileSync(paths.eventsPath, 'utf8');
    const conflict = runCliFailure(['init', '--manifest', 'source.json', '--profile', 'live-smoke'], repoDir);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /manifest already exists/i);
    assert.match(conflict.stderr, /init --force --manifest/);
    assert.deepEqual(preserved.map((file) => fs.readFileSync(file, 'utf8')), original);
    assert.equal(fs.readFileSync(paths.eventsPath, 'utf8'), eventsBefore);

    writeJsonAtomic(paths.manifestPath, manifest);
    runCli(['manifest-ack', '--reason', 'The first package is ready'], repoDir);
    const running = readJsonSafe(paths.statePath);
    assert.equal(running.loop_status, 'RUNNING');
    assert.equal(running.active_pack_id, 'FIRST');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('init --force --manifest replaces a pending manifest and resets the workspace', () => {
  const repoDir = makeTempDir('grow-loop-force-init-');
  try {
    const sourcePath = path.join(repoDir, 'source.json');
    writeJsonAtomic(sourcePath, { packs: [startablePack({ id: 'OLD', title: 'Original package' })] });
    const { state_dir } = runCli(['init', '--manifest', 'source.json'], repoDir);
    const paths = getStatePaths(state_dir);
    const first = runCli(['next'], repoDir);
    assert.equal(first.pack_id, 'OLD');
    assert.equal(first.action, 'IMPLEMENT');

    writeJsonAtomic(paths.manifestPath, { packs: [{ id: 'OLD', title: 'Pending manual edit' }] });
    const blocked = runCliFailure(['init'], repoDir);
    assert.equal(blocked.status, 1);
    assert.equal(JSON.parse(blocked.stdout).error, 'manifest_changed');
    const conflict = runCliFailure(['init', '--manifest', 'source.json'], repoDir);
    assert.equal(conflict.status, 1);
    assert.deepEqual(JSON.parse(conflict.stdout), {
      ...JSON.parse(blocked.stdout),
      replace_command: 'grow-loop init --force --manifest <file>'
    });
    const forceWithoutSource = runCliFailure(['init', '--force'], repoDir);
    assert.equal(forceWithoutSource.status, 1);
    assert.deepEqual(JSON.parse(forceWithoutSource.stdout), JSON.parse(blocked.stdout));

    const preserved = [paths.configPath, paths.manifestPath, paths.statePath, paths.manifestSnapshotPath, paths.eventsPath];
    const before = preserved.map((file) => fs.readFileSync(file, 'utf8'));
    const invalid = runCliFailure(['init', '--force', '--manifest', 'missing.json'], repoDir);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /--manifest must point to a grow-loop JSON manifest/);
    assert.deepEqual(preserved.map((file) => fs.readFileSync(file, 'utf8')), before);

    const replacement = { project: 'replacement', packs: [startablePack({ id: 'NEW' })] };
    writeJsonAtomic(sourcePath, replacement);
    const forced = runCli(['init', '--force', '--manifest', 'source.json', '--profile', 'live-smoke'], repoDir);
    assert.equal(forced.ok, true);
    assert.deepEqual(readJsonSafe(paths.manifestPath), replacement);
    assert.deepEqual(readJsonSafe(paths.manifestSnapshotPath), replacement);
    assert.equal(readJsonSafe(paths.configPath).profile, 'live-smoke');
    const state = readJsonSafe(paths.statePath);
    assert.equal(state.profile, 'live-smoke');
    assert.deepEqual(Object.keys(state.packs), ['NEW']);
    assert.equal(runCli(['status'], repoDir).manifest_change_pending, undefined);
    const restarted = runCli(['next'], repoDir);
    assert.equal(restarted.pack_id, 'NEW');
    assert.equal(restarted.action, 'IMPLEMENT');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('init --handoff preserves plan order and gates preflight until required fields are acknowledged', () => {
  const repoDir = makeTempDir('grow-loop-handoff-init-');
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const sourceFile = 'task.manifest.json';
  const first = {
    id: 'W9', title: 'First package', goal: 'Prepare the changes', depends_on: [],
    acceptance_criteria: ['AC-15 · Checklist is complete'],
    open_questions: ['Which fixture should be migrated?'],
    external_effects: ['Replace the fixture data'],
    scope_files: [], tags: []
  };
  const second = {
    id: 'W2', title: 'Second package', goal: 'Verify the changes', depends_on: ['W9'],
    acceptance_criteria: ['AC-16 · Verification passes'], open_questions: [], external_effects: [],
    scope_files: ['src/verify.mjs'], tags: ['verification']
  };
  const source = { project: 'test-project', upstream_source: 'test-plan', packs: [first, second] };
  const needs = ['scope_files', 'risk', 'tags'];
  try {
    writeJsonAtomic(path.join(repoDir, sourceFile), source);
    assert.match(fail('init', '--manifest', sourceFile, '--handoff', sourceFile).stderr, /Specify exactly one/);
    const init = cli('init', '--handoff', sourceFile);
    assert.deepEqual(init.imported_packs, [{ id: 'W9', needs }, { id: 'W2', needs: ['risk'] }]);
    assert.ok(init.next_steps.some((step) => step.includes('manifest-ack')));
    const paths = getStatePaths(init.state_dir);
    const manifest = readJsonSafe(paths.manifestPath);
    assert.deepEqual(manifest, {
      ...source,
      packs: [
        { ...first, upstream_ref: 'test-plan#W9', handoff: { source: 'test-plan', needs } },
        { ...second, upstream_ref: 'test-plan#W2', handoff: { source: 'test-plan', needs: ['risk'] } }
      ]
    });
    assert.deepEqual(cli('status').packs.map(({ id, needs }) => ({ id, needs })), init.imported_packs);
    const state = readJsonSafe(paths.statePath);
    assert.equal(state.packs.W9.status, 'PENDING');
    const fill = cli('next');
    assert.equal(fill.action, 'NEEDS_FILL');
    assert.equal(fill.pack_id, 'W9');
    assert.deepEqual(fill.needs, needs);
    assert.ok(fill.next_steps.some((step) => step.includes('pack scope')));
    const shell = cli('status', '--format', 'shell');
    assert.deepEqual(shell.question, fill.question);
    assert.equal(shell.now.waiting_for, 'human');
    assert.equal(shell.now.reason, 'NEEDS_FILL');
    assert.deepEqual(shell.question.options, []);
    assert.equal(shell.question.answer_command, null);
    for (const field of needs) assert.ok(shell.question.body.includes(field));
    assert.match(shell.question.body, /manifest\.json/);
    const blocked = fail('dispatch', '--dry-run');
    assert.match(blocked.stderr, /finish handoff preflight/);
    assert.deepEqual(JSON.parse(blocked.stdout).question, fill.question);
    assert.match(fail('record', 'implement', '--passed').stderr, /finish handoff preflight/);
    assert.deepEqual(readJsonSafe(paths.statePath), state);
    assert.ok(!readEvents(paths.eventsPath).some(({ type }) => type === 'preflight_evaluated'));

    cli('pack', 'scope', '--id', 'W9', '--add', 'src/fixture.mjs', '--reason', 'Fixture scope');
    assert.deepEqual(cli('next').needs, ['risk', 'tags']);
    const partial = readJsonSafe(paths.manifestPath);
    Object.assign(partial.packs[0], { risk: 'unknown', tags: ['fixtures'] });
    writeJsonAtomic(paths.manifestPath, partial);
    assert.equal(JSON.parse(fail('next').stdout).error, 'manifest_changed');
    cli('manifest-ack', '--reason', 'Classify the work');
    assert.deepEqual(cli('next').needs, ['risk']);
    partial.packs[0].risk = 'high';
    writeJsonAtomic(paths.manifestPath, partial);
    cli('manifest-ack', '--reason', 'Confirm risk');

    const ambiguity = cli('next');
    assert.equal(ambiguity.gate.reason, ALLOWED_GATE_REASONS.AMBIGUITY);
    assert.deepEqual(ambiguity.gate.questions, first.open_questions);
    assert.deepEqual(readJsonSafe(paths.manifestPath).packs[0].handoff.needs, []);
    assert.equal(cli('status').packs[0].needs, undefined);
    assert.equal(cli('status').manifest_change_pending, undefined);
    assert.match(fail('dispatch', '--dry-run').stderr, /finish handoff preflight/);
    const effect = cli('resume', '--decision', 'Use the test fixture', '--action', 'approve').next;
    assert.equal(effect.gate.reason, ALLOWED_GATE_REASONS.EXTERNAL_EFFECT);
    assert.deepEqual(effect.gate.questions, first.external_effects);
    assert.match(fail('resume', '--action', 'aprove', '--decision', 'typo').stderr, /EXTERNAL_EFFECT/);
    assert.match(fail('resume', '--action', 'approve').stderr, /--decision/);
    partial.packs[0].external_effects.push('Upload the fixture');
    writeJsonAtomic(paths.manifestPath, partial);
    cli('manifest-ack', '--reason', 'Add upload');
    assert.deepEqual(cli('next').gate.questions, partial.packs[0].external_effects);
    assert.match(fail('answer', '--question', effect.question.id, '--option', 'approve', '--text', 'Old').stderr, /已经变化/);
    const implementation = cli('resume', '--decision', 'Approve replacing the fixture', '--action', 'approve').next;
    assert.equal(implementation.action, 'IMPLEMENT');
    assert.equal(implementation.tier, 'tier2');
    assert.ok(implementation.warnings.some((warning) => warning.includes('避坑提示')));
    partial.packs[0].external_effects.push('Send the receipt');
    writeJsonAtomic(paths.manifestPath, partial);
    cli('manifest-ack', '--reason', 'Add receipt');
    assert.deepEqual(cli('next').gate.questions, ['Send the receipt']);
    assert.equal(cli('resume', '--action', 'approve', '--decision', 'Send it').status, 'IMPLEMENT');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a hand-written package without a goal, scope or acceptance criteria does not start', () => {
  const repoDir = makeTempDir('grow-loop-pack-fields-');
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  try {
    const sourcePath = path.join(repoDir, 'delivery.json');
    writeJsonAtomic(sourcePath, { project: 'fields', packs: [
      { id: 'W1', title: 'Write the notice', goal: '  ', scope_files: [] },
      { id: 'W2', title: 'Send the notice', goal: 'Send it', scope_files: ['src/send.mjs'], acceptance_criteria: ['  '] }
    ] });
    const init = cli('init', '--manifest', sourcePath);
    const paths = getStatePaths(init.state_dir);
    assert.deepEqual(cli('status').packs.map(({ id, needs }) => ({ id, needs })), [
      { id: 'W1', needs: ['goal', 'scope_files', 'acceptance_criteria'] },
      { id: 'W2', needs: ['acceptance_criteria'] }
    ]);

    const stop = cli('next');
    assert.equal(stop.action, 'NEEDS_FILL');
    assert.equal(stop.pack_id, 'W1');
    assert.deepEqual(stop.needs, ['goal', 'scope_files', 'acceptance_criteria']);
    assert.ok(stop.next_steps[0].includes('acceptance_criteria lists at least one check'));
    assert.ok(stop.next_steps.some((step) => step.includes('pack scope')));
    const shell = cli('status', '--format', 'shell');
    assert.equal(shell.question.kind, 'NEEDS_FILL');
    assert.ok(shell.question.body.includes('验收标准（acceptance_criteria'));
    assert.ok(shell.question.body.includes('这个包要做成什么（goal'));
    assert.match(fail('dispatch', '--dry-run').stderr, /fill the package fields/);
    assert.match(fail('record', 'implement', '--passed').stderr, /fill the package fields/);
    assert.match(fail('dispatch', '--dry-run', '--pack', 'W2').stderr, /fill the package fields/);
    const state = readJsonSafe(paths.statePath);
    assert.equal(state.packs.W1.status, 'PENDING');
    assert.ok(!state.packs.W1.started_at);
    assert.ok(!readEvents(paths.eventsPath).some(({ type }) => type === 'preflight_evaluated'));

    const manifest = readJsonSafe(paths.manifestPath);
    Object.assign(manifest.packs[0], { goal: 'Write the notice text', scope_files: ['src/notice.mjs'], acceptance_criteria: ['The notice names the event'] });
    writeJsonAtomic(paths.manifestPath, manifest);
    cli('manifest-ack', '--reason', 'Fill W1');
    const started = cli('next');
    assert.equal(started.action, 'IMPLEMENT');
    assert.equal(started.pack_id, 'W1');
    assert.equal(cli('status').packs[0].needs, undefined);

    // A started package keeps going when its criteria are edited away.
    manifest.packs[0].acceptance_criteria = [];
    writeJsonAtomic(paths.manifestPath, manifest);
    cli('manifest-ack', '--reason', 'Drop the old criterion');
    assert.equal(cli('next').action, 'IMPLEMENT');
    assert.equal(cli('status').packs[0].needs, undefined);
    assert.equal(cli('record', 'implement', '--passed', '--summary', 'Notice written').outcome, 'ready_for_verify');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('import --handoff audits appends and init --force --handoff shares the replacement rules', () => {
  const repoDir = makeTempDir('grow-loop-handoff-import-');
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const file = 'handoff.json';
  const filePath = path.join(repoDir, file);
  const importedPack = {
    id: 'W8', title: 'Review the fixture', goal: 'Review the result', depends_on: ['LOCAL'],
    acceptance_criteria: ['Fixture checks pass'], open_questions: [], external_effects: [],
    scope_files: ['src/fixture.mjs'], tags: ['fixtures']
  };
  const report = {
    valid: true, errors: [], requirements: [], criteria: [], work_entries: [],
    revision: 4, limits: {}, packs: [importedPack]
  };
  try {
    writeJsonAtomic(path.join(repoDir, 'local.json'), { project: 'local', packs: [startablePack({ id: 'LOCAL' })] });
    const { state_dir } = cli('init', '--manifest', 'local.json');
    const paths = getStatePaths(state_dir);
    const append = ['import', '--handoff', file, '--reason', 'Append planned review'];
    assert.match(fail('import', '--handoff', file).stderr, /non-empty --reason/);
    assert.match(fail('init', '--handoff', file).stderr, /init --force --handoff/);

    writeJsonAtomic(filePath, { ...report, valid: false, errors: ['Missing goal', 'Missing criterion'] });
    assert.match(fail(...append).stderr, /Missing goal[\s\S]*Missing criterion/);
    writeJsonAtomic(filePath, { ...report, errors: ['Invalid dependency'] });
    assert.match(fail(...append).stderr, /Invalid dependency/);
    writeJsonAtomic(filePath, { ...report, packs: [{ ...importedPack, depends_on: ['UNKNOWN'] }] });
    assert.match(fail(...append).stderr, /depends on unknown pack UNKNOWN/);
    assert.deepEqual(cli('status').packs.map(({ id }) => id), ['LOCAL']);

    writeJsonAtomic(filePath, report);
    assert.deepEqual(cli(...append).imported_packs, [{ id: 'W8', needs: ['risk'] }]);
    assert.match(fail(...append).stderr, /Pack W8 already exists/);
    const manifest = readJsonSafe(paths.manifestPath);
    assert.equal(manifest.project, 'local');
    assert.deepEqual(manifest.packs.map(({ id }) => id), ['LOCAL', 'W8']);
    assert.deepEqual(manifest.packs[1], {
      ...importedPack, upstream_ref: 'handoff.json (revision 4)#W8',
      handoff: { source: 'handoff.json (revision 4)', needs: ['risk'] }
    });
    assert.deepEqual(readJsonSafe(paths.manifestSnapshotPath), manifest);
    const writes = readEvents(paths.eventsPath).filter(({ type }) => type === 'manifest_changed');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].reason, 'Append planned review');
    assert.equal(writes[0].source, 'handoff_import');
    assert.deepEqual(writes[0].changes.added_packs, ['W8']);
    assert.equal(cli('next').action, 'IMPLEMENT');

    manifest.packs[0].title = 'Pending edit';
    writeJsonAtomic(paths.manifestPath, manifest);
    assert.equal(JSON.parse(fail(...append).stdout).error, 'manifest_changed');
    assert.equal(JSON.parse(fail('init', '--handoff', file).stdout).replace_command, 'grow-loop init --force --handoff <file>');
    assert.match(fail('init', '--force', '--handoff', file).stderr, /depends on unknown pack LOCAL/);
    assert.deepEqual(readJsonSafe(paths.manifestPath), manifest);

    writeJsonAtomic(filePath, { ...report, packs: [{ ...importedPack, depends_on: [] }] });
    cli('init', '--force', '--handoff', file, '--profile', 'live-smoke');
    const replacement = readJsonSafe(paths.manifestPath);
    assert.equal(replacement.project, 'handoff');
    assert.equal(replacement.upstream_source, 'handoff.json (revision 4)');
    assert.deepEqual(replacement.packs.map(({ id }) => id), ['W8']);
    assert.deepEqual(readJsonSafe(paths.manifestSnapshotPath), replacement);
    const status = cli('status');
    assert.equal(status.profile, 'live-smoke');
    assert.equal(status.active_pack_id, 'W8');
    assert.equal(status.manifest_change_pending, undefined);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('handoff decisions reach the brief verbatim and malformed decisions stop at every manifest entry', () => {
  const repoDir = makeTempDir('grow-loop-handoff-decisions-');
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const decision = '你选：邮件 通知；短信\n你的原话：  都要 `notify()`\r ';
  const pack = {
    id: 'W1', title: 'Notify', goal: 'Send the notice', depends_on: [],
    acceptance_criteria: ['A notice is sent'], open_questions: [], external_effects: [],
    decisions: [{ question: '用哪种通知？', decision }],
    scope_files: ['src/notify.mjs'], tags: ['notify']
  };
  const plan = (packs) => ({ project: 'notify', upstream_source: 'plan', packs });
  try {
    writeJsonAtomic(path.join(repoDir, 'renamed.json'), plan([{ ...pack, decisions: [{ question: '用哪种通知？', answer: decision }] }]));
    for (const flag of ['--handoff', '--manifest']) {
      assert.match(fail('init', flag, 'renamed.json').stderr, /Pack W1 decisions\[0\]\.decision must be a non-empty string with the verbatim answer\. Rename answer to decision\./);
    }
    writeJsonAtomic(path.join(repoDir, 'task.manifest.json'), plan([pack]));
    const init = cli('init', '--handoff', 'task.manifest.json');
    const paths = getStatePaths(init.state_dir);
    const manifest = readJsonSafe(paths.manifestPath);
    assert.deepEqual(manifest.packs[0].decisions, [{ question: '用哪种通知？', decision, at: null }]);

    manifest.packs[0].risk = 'low';
    manifest.packs[0].decisions.push({ question: ' ', decision: '另起一条' });
    writeJsonAtomic(paths.manifestPath, manifest);
    assert.ok(cli('status').manifest_change_pending);
    assert.match(fail('manifest-ack', '--reason', 'Fill risk').stderr, /Pack W1 decisions\[1\]\.question must be a non-empty string\./);
    manifest.packs[0].decisions.pop();
    writeJsonAtomic(paths.manifestPath, manifest);
    cli('manifest-ack', '--reason', 'Fill risk');
    assert.equal(cli('next').action, 'IMPLEMENT');
    const task = fs.readFileSync(path.join(cli('dispatch', '--dry-run').run_dir, 'task.md'), 'utf8');
    assert.ok(task.includes('- 方案问题：用哪种通知？（时间：未记录）'));
    assert.ok(task.includes('\n' + decision + '\n'));

    // An older workspace whose accepted snapshot holds a malformed entry still reads and can be repaired.
    manifest.packs[0].decisions = [{ question: '用哪种通知？', answer: '旧字段' }];
    writeJsonAtomic(paths.manifestPath, manifest);
    writeJsonAtomic(paths.manifestSnapshotPath, manifest);
    assert.equal(cli('status').manifest_change_pending, undefined);
    manifest.packs[0].decisions = [{ question: '用哪种通知？', decision: '旧字段' }];
    writeJsonAtomic(paths.manifestPath, manifest);
    cli('manifest-ack', '--reason', 'Rename the old field');
    assert.deepEqual(readJsonSafe(paths.manifestSnapshotPath).packs[0].decisions, manifest.packs[0].decisions);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('the confirmed manifest replaces a removed active pack, preserves history, and reopens a completed loop', () => {
  const repoDir = makeTempDir('grow-loop-manifest-sync-');
  try {
    const manifest = {
      project: 'checkout',
      packs: [
        { id: 'REMOVED', title: 'Remove legacy checkout' },
        { id: 'DONE', title: 'Validate checkout', risk: 'low' },
        { id: 'KEEP', title: 'Update checkout docs' }
      ].map(startablePack)
    };
    const importPath = path.join(repoDir, 'delivery.json');
    writeJsonAtomic(importPath, manifest);
    const init = runCli(['init', '--manifest', importPath], repoDir);
    const paths = getStatePaths(init.state_dir);
    assert.deepEqual(readJsonSafe(paths.manifestPath), manifest);
    assert.deepEqual(readJsonSafe(paths.manifestSnapshotPath), manifest);
    assert.deepEqual(runCli(['status'], repoDir).packs.map(({ id }) => id), ['REMOVED', 'DONE', 'KEEP']);

    runCli(['record', 'commit', '--pack', 'DONE', '--sha', '123456789'], repoDir);
    assert.equal(runCli(['next'], repoDir).pack_id, 'REMOVED');
    const before = readJsonSafe(paths.statePath);
    assert.equal(before.active_pack_id, 'REMOVED');

    manifest.packs = [
      { ...manifest.packs[1], title: 'Reworded title', risk: 'high' },
      startablePack({ id: 'NEXT', title: 'Enable the new checkout' }),
      manifest.packs[2]
    ];
    writeJsonAtomic(paths.manifestPath, manifest);
    runCli(['manifest-ack', '--reason', 'Ship the new checkout first'], repoDir);
    const after = readJsonSafe(paths.statePath);
    assert.equal(after.active_pack_id, 'NEXT');
    assert.equal(after.loop_status, 'RUNNING');
    assert.deepEqual(after.pack_order, ['DONE', 'NEXT', 'KEEP']);
    assert.deepEqual(after.packs.REMOVED, before.packs.REMOVED);
    assert.deepEqual(after.packs.DONE, before.packs.DONE);
    const enabled = runCli(['next'], repoDir);
    assert.equal(enabled.pack_id, 'NEXT');
    assert.equal(enabled.action, 'IMPLEMENT');

    runCli(['record', 'commit', '--sha', '234567891'], repoDir);
    assert.equal(runCli(['record', 'commit', '--sha', '345678912'], repoDir).loop_status, 'COMPLETED');
    manifest.packs.push(startablePack({ id: 'FOLLOWUP', title: 'Verify the rollout' }));
    writeJsonAtomic(paths.manifestPath, manifest);
    assert.equal(runCli(['status'], repoDir).loop_status, 'COMPLETED');
    runCli(['manifest-ack', '--reason', 'Add rollout verification'], repoDir);
    const reopened = readJsonSafe(paths.statePath);
    assert.equal(reopened.loop_status, 'RUNNING');
    assert.equal(reopened.active_pack_id, 'FOLLOWUP');
    const followup = runCli(['next'], repoDir);
    assert.equal(followup.pack_id, 'FOLLOWUP');
    assert.equal(followup.action, 'IMPLEMENT');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('package selection follows dependencies, keeps started packages, and explains a stuck plan', () => {
  const plan = (...packs) => ({ project: 'schedule', packs });
  const stateFor = (manifest) => createInitialState('.', '.loop', 'standard-test', manifest);
  const commit = (state, manifest, id) => {
    state.packs[id].status = 'COMMITTED';
    return selectActivePack(state, manifest);
  };

  const chain = plan({ id: 'W1' }, { id: 'W2', depends_on: ['W1'] });
  const ordered = stateFor(chain);
  assert.equal(ordered.active_pack_id, 'W1');
  assert.equal(commit(ordered, chain, 'W1'), 'W2');

  const reversed = plan({ id: 'W2', depends_on: ['W1'] }, { id: 'W1', depends_on: [] });
  const backwards = stateFor(reversed);
  assert.equal(backwards.active_pack_id, 'W1');
  assert.equal(commit(backwards, reversed, 'W1'), 'W2');

  const independent = plan({ id: 'A' }, { id: 'B' }, { id: 'C' });
  const parallel = stateFor(independent);
  assert.deepEqual([parallel.active_pack_id, commit(parallel, independent, 'A'), commit(parallel, independent, 'B'),
    commit(parallel, independent, 'C')], ['A', 'B', 'C', null]);

  const join = plan({ id: 'W3', depends_on: ['W1', 'W2'] }, { id: 'W1' }, { id: 'W2' });
  const joined = stateFor(join);
  assert.equal(joined.active_pack_id, 'W1');
  joined.active_pack_id = commit(joined, join, 'W1');
  assert.equal(joined.active_pack_id, 'W2');
  assert.equal(commit(joined, join, 'W2'), 'W3');

  // An active package that has started, or is waiting for a human, is never skipped, even when a
  // dependency was added after it started.
  const busy = plan({ id: 'W1' }, { id: 'W2', depends_on: ['W4'] }, { id: 'W3', depends_on: ['W4'] }, { id: 'W4' });
  for (const status of ['IMPLEMENT', 'VERIFY', 'REVIEW', 'READY_TO_COMMIT', 'PAUSED_FOR_HUMAN']) {
    const state = stateFor(busy);
    state.active_pack_id = 'W2';
    state.packs.W2.status = status;
    assert.equal(selectActivePack(state, busy), 'W2', status);
  }
  const waiting = stateFor(busy);
  waiting.active_pack_id = 'W3';
  assert.equal(selectActivePack(waiting, busy), 'W1');
  waiting.packs.W1.status = 'COMMITTED';
  waiting.packs.W4.status = 'IMPLEMENT';
  assert.equal(selectActivePack(waiting, busy), 'W4');
  // A ready active package keeps its place when the manifest is reordered.
  const ready = plan({ id: 'B' }, { id: 'A' });
  const kept = stateFor(plan({ id: 'A' }, { id: 'B' }));
  syncManifestIntoState(kept, ready);
  assert.equal(kept.active_pack_id, 'A');

  // A started package no longer waits, so a cycle through it does not block the other package.
  const looped = plan({ id: 'A', depends_on: ['B'] }, { id: 'B', depends_on: ['A'] });
  const started = stateFor(looped);
  started.packs.A.status = 'IMPLEMENT';
  assert.deepEqual(describeBlockedPacks(started, looped),
    [{ id: 'B', waiting_on: ['A'], unknown: [], removed: [], cycle: null }]);
  assert.doesNotThrow(() => validateDependencies(looped, started.packs));
  assert.deepEqual(dependencyGraph(plan({ id: 'A', depends_on: ['C', 'B', 'C'] }, { id: 'D', depends_on: null })),
    dependencyGraph(plan({ id: 'A', depends_on: ['B', 'C'] }, { id: 'D' })));
  assert.notDeepEqual(dependencyGraph(plan({ id: 'A', depends_on: 'B' })), dependencyGraph(plan({ id: 'A', depends_on: ['B'] })));
  // Approving a preflight gate returns the package to PENDING, so a cycle through it still counts.
  started.packs.A.status = 'PAUSED_FOR_HUMAN';
  started.packs.A.gate = { reason: ALLOWED_GATE_REASONS.AMBIGUITY };
  assert.throws(() => validateDependencies(looped, started.packs), /cycle: A -> B -> A\./);
  assert.deepEqual(describeBlockedPacks(started, looped)[0].cycle, ['B', 'A', 'B']);
  started.packs.A.gate = { reason: ALLOWED_GATE_REASONS.EXTERNAL_COMMIT, resume_status: 'PAUSED_FOR_HUMAN',
    prior_gate: { reason: ALLOWED_GATE_REASONS.AMBIGUITY } };
  assert.throws(() => validateDependencies(looped, started.packs), /cycle: A -> B -> A\./);
  started.packs.A.gate = { reason: ALLOWED_GATE_REASONS.REVIEW_CAP_REACHED };
  assert.doesNotThrow(() => validateDependencies(looped, started.packs));
  assert.throws(() => validateDependencies(plan({ id: 'A', depends_on: ['constructor'] }, { id: 'constructor', depends_on: ['A'] })),
    /cycle: A -> constructor -> A\./);

  // A directive for a package other than the active one names it in every command.
  const stateDir = makeTempDir('grow-loop-directive-');
  const spaced = plan({ id: 'A' }, { id: 'Phase Two' });
  const directive = (status, active, manifest = independent) => {
    const state = stateFor(manifest);
    const pack = state.packs[manifest.packs[1].id];
    pack.status = status;
    if (status === 'PAUSED_FOR_HUMAN') pack.gate = { reason: ALLOWED_GATE_REASONS.AMBIGUITY, allowed_resume_actions: ['approve'] };
    state.active_pack_id = active;
    return buildNextDirective({ stateDir, config: useFixtureReviewer({}), state, manifest }, pack, manifest.packs[1]);
  };
  try {
    assert.equal(directive('IMPLEMENT', 'B').next_command, 'grow-loop dispatch --dry-run (then grow-loop dispatch)');
    assert.equal(directive('IMPLEMENT', 'A').next_command, 'grow-loop dispatch --dry-run --pack B (then grow-loop dispatch --pack B)');
    assert.match(directive('REVIEW', 'A').next_command, /^grow-loop dispatch --stage review --pack B \(self: .* --pack B\)$/);
    assert.match(directive('VERIFY', 'A').next_command, /^grow-loop verify --pack B .*"grow-loop record verify --failed --pack B \.\.\."/);
    assert.match(directive('PAUSED_FOR_HUMAN', 'A', spaced).resume_hint, / --pack "Phase Two"$/);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }

  const stuck = plan(
    { id: 'W1', depends_on: ['W2'] }, { id: 'W2', depends_on: ['W1'] }, { id: 'W3', depends_on: ['W9'] },
    { id: 'W4', depends_on: ['OLD'] }, { id: 'W5', depends_on: ['W1', 'DONE'] }, { id: 'DONE' }
  );
  const blocked = stateFor(plan(...stuck.packs, { id: 'OLD' }));
  blocked.packs.DONE.status = 'COMMITTED';
  syncManifestIntoState(blocked, stuck);
  assert.equal(blocked.active_pack_id, 'W1');
  assert.deepEqual(describeBlockedPacks(blocked, stuck), [
    { id: 'W1', waiting_on: ['W2'], unknown: [], removed: [], cycle: ['W1', 'W2', 'W1'] },
    { id: 'W2', waiting_on: ['W1'], unknown: [], removed: [], cycle: ['W2', 'W1', 'W2'] },
    { id: 'W3', waiting_on: [], unknown: ['W9'], removed: [], cycle: null },
    { id: 'W4', waiting_on: [], unknown: [], removed: ['OLD'], cycle: null },
    { id: 'W5', waiting_on: ['W1'], unknown: [], removed: [], cycle: null }
  ]);

  assert.doesNotThrow(() => validateDependencies(reversed));
  assert.doesNotThrow(() => validateDependencies(plan({ id: 'W1', depends_on: null })));
  assert.doesNotThrow(() => validateDependencies(plan({ id: 'W1', depends_on: ['W0'] }), { W0: { status: 'COMMITTED' } }));
  assert.doesNotThrow(() => validateDependencies(plan({ id: 'W1', depends_on: ['W2'] }, { id: 'W2', depends_on: ['W1'] }),
    { W1: { status: 'COMMITTED' } }));
  for (const [manifest, history, expected] of [
    [plan({ id: 'W1', depends_on: ['W2'] }, { id: 'W2', depends_on: ['W1'] }), {}, /cycle: W1 -> W2 -> W1\./],
    [plan({ id: 'W1', depends_on: ['W1'] }), {}, /cycle: W1 -> W1\./],
    [plan({ id: 'W1', depends_on: ['W9'] }), {}, /Pack W1 depends on unknown pack W9\./],
    [plan({ id: 'W1', depends_on: ['OLD'] }), { OLD: { status: 'PENDING' } }, /removed from the manifest before it was committed/],
    [plan({ id: 'W1', depends_on: 'W0' }), {}, /must list pack IDs in depends_on/]
  ]) assert.throws(() => validateDependencies(manifest, history), expected);
});

test('next runs a reverse-ordered plan through the full flow in dependency order and keeps a gated package', () => {
  const repoDir = makeTempDir('grow-loop-dependency-flow-');
  const planDir = makeTempDir('grow-loop-dependency-plan-');
  const cli = (...args) => runCli(args, repoDir);
  try {
    fixtureGit(repoDir, 'init');
    const planPath = path.join(planDir, 'delivery.json');
    writeJsonAtomic(planPath, { project: 'login', packs: [
      { id: 'W3', title: 'Login page', depends_on: ['W1', 'W2'], scope_files: ['page.txt'] },
      { id: 'W2', title: 'Session store', depends_on: ['W1'], scope_files: ['session.txt'] },
      { id: 'W1', title: 'Login API', open_questions: ['Keep the old endpoint?'], scope_files: ['api.txt'] },
      { id: 'W4', title: 'Docs', scope_files: ['docs.txt'] }
    ].map(startablePack) });
    cli('init', '--manifest', planPath, '--state-dir', '.loop');
    const planConfig = path.join(repoDir, '.loop', 'config.json');
    writeJsonAtomic(planConfig, useFixtureReviewer(readJsonSafe(planConfig)));
    fixtureCommit(repoDir, 'fixture baseline', '.gitignore');

    const gate = cli('next');
    assert.equal(gate.pack_id, 'W1');
    assert.equal(gate.gate.reason, ALLOWED_GATE_REASONS.AMBIGUITY);
    assert.equal(cli('next').pack_id, 'W1');
    assert.equal(cli('status', '--format', 'shell').now.pack_id, 'W1');
    assert.equal(cli('resume', '--decision', 'Keep it', '--action', 'approve').next.action, 'IMPLEMENT');

    const order = [];
    const chosenAtCommit = [];
    for (const file of ['api.txt', 'session.txt', 'page.txt', 'docs.txt']) {
      const next = cli('next');
      assert.equal(next.action, 'IMPLEMENT');
      order.push(next.pack_id);
      fs.writeFileSync(path.join(repoDir, file), `${next.pack_id}\n`, 'utf8');
      cli('record', 'implement', '--passed');
      cli('record', 'verify', '--passed', '--allow-self-report');
      assert.equal(cli(...reviewArgs('pass', [], 'fixture-reviewer')).outcome, 'review_passed');
      fixtureCommit(repoDir, `feat(${next.pack_id}): fixture`, file);
      chosenAtCommit.push(cli('record', 'commit', '--from-git').next_pack_id);
    }
    assert.deepEqual(order, ['W1', 'W2', 'W3', 'W4']);
    assert.deepEqual(chosenAtCommit, ['W2', 'W3', 'W4', null]);
    assert.equal(cli('next').action, 'COMPLETED');
    assert.deepEqual(readEvents(path.join(repoDir, '.loop', 'events.jsonl')).filter(({ type }) => type === 'pack_committed')
      .map(({ pack_id }) => pack_id), order);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(planDir, { recursive: true, force: true });
  }
});

test('a plan where no package can start names each reason, and dependency edits are checked on entry', () => {
  const { repoDir, ctx } = setupCtx([
    { id: 'W1', depends_on: ['W2'] }, { id: 'W2', depends_on: ['W1'] }, { id: 'W3', depends_on: ['W9'] }
  ]);
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  try {
    const blocked = cli('next');
    assert.equal(blocked.action, 'BLOCKED_DEPENDENCY');
    assert.equal(blocked.pack_id, 'W1');
    assert.deepEqual(blocked.missing_dependencies, ['W2']);
    assert.deepEqual(blocked.blocked_packs.map(({ id, cycle, unknown }) => [id, cycle, unknown]), [
      ['W1', ['W1', 'W2', 'W1'], []], ['W2', ['W2', 'W1', 'W2'], []], ['W3', null, ['W9']]
    ]);
    assert.match(blocked.message, /W1 is in a dependency cycle W1 -> W2 -> W1; waits for W2\./);
    assert.match(blocked.message, /W3 depends on unknown pack W9\./);
    assert.equal(blocked.question.title, '没有能开工的包');
    assert.match(blocked.question.body, /- W1：和别的包互相等：W1 → W2 → W1；等 W2 登记提交/);
    assert.match(blocked.question.body, /- W3：依赖的 W9 不存在/);
    assert.match(blocked.question.body, /depends_on/);
    assert.doesNotMatch(blocked.question.body, /顺序/);
    assert.deepEqual(cli('next'), blocked);
    const shell = cli('status', '--format', 'shell');
    assert.deepEqual(shell.question, blocked.question);
    assert.equal(shell.now.reason, 'BLOCKED_DEPENDENCY');

    // Manifest writes that leave the dependency graph alone keep working in an older workspace.
    cli('pack', 'scope', '--id', 'W3', '--add', 'src/w3.mjs', '--reason', '补范围');
    const manifest = readJsonSafe(ctx.paths.manifestPath);
    manifest.packs[2].depends_on = ['W1'];
    writeJsonAtomic(ctx.paths.manifestPath, manifest);
    assert.match(fail('manifest-ack', '--reason', '改依赖').stderr, /cycle: W1 -> W2 -> W1\./);
    assert.ok(cli('status').manifest_change_pending);
    manifest.packs[0].depends_on = [];
    writeJsonAtomic(ctx.paths.manifestPath, manifest);
    cli('manifest-ack', '--reason', '去掉环');
    const next = cli('next');
    assert.equal(next.action, 'IMPLEMENT');
    assert.equal(next.pack_id, 'W1');

    const handoff = path.join(repoDir, 'handoff.json');
    const imported = (id, depends_on) => ({ id, title: id, goal: id, depends_on, acceptance_criteria: [],
      open_questions: [], external_effects: [], scope_files: [`${id}.txt`], tags: ['x'] });
    writeJsonAtomic(handoff, { project: 'x', upstream_source: 'plan', packs: [imported('W7', ['W8']), imported('W8', ['W7'])] });
    assert.match(fail('import', '--handoff', handoff, '--reason', '追加').stderr, /cycle: W7 -> W8 -> W7\./);
    assert.match(fail('init', '--force', '--handoff', handoff).stderr, /cycle: W7 -> W8 -> W7\./);
    assert.deepEqual(readJsonSafe(ctx.paths.manifestPath).packs.map(({ id }) => id), ['W1', 'W2', 'W3']);

    // With another package able to start, a blocked package reached by --pack names only its own wait.
    manifest.packs.push(imported('W4', ['W3']));
    manifest.packs[3].handoff = { source: 'plan', needs: [] };
    writeJsonAtomic(ctx.paths.manifestPath, manifest);
    cli('manifest-ack', '--reason', '追加 W4');
    const early = JSON.parse(fail('dispatch', '--pack', 'W4', '--dry-run').stdout).question;
    assert.equal(early.title, '请先处理还没完成的前置包');
    assert.match(early.body, /为什么停：W4 要等前置包做完才能开工。\n现在什么情况：\n- W4：等 W3 登记提交\n下一步：\n运行 grow-loop next/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('preflight approval, pack insert, forced init and redaction follow the dependency rules', () => {
  const dirs = [];
  const workspace = (packs, config) => {
    const setup = setupCtx(packs, config);
    dirs.push(setup.repoDir);
    return { ...setup, cli: (...args) => runCli(args, setup.repoDir), fail: (...args) => runCliFailure(args, setup.repoDir) };
  };
  try {
    // Approving a gate continues that package only, and says when it now waits for another.
    const gated = workspace([{ id: 'A', open_questions: ['Keep the old flow?'] }, { id: 'B' }]);
    assert.equal(gated.cli('next').gate.reason, ALLOWED_GATE_REASONS.AMBIGUITY);
    const manifest = readJsonSafe(gated.ctx.paths.manifestPath);
    manifest.packs[0].depends_on = ['B'];
    manifest.packs[1].depends_on = ['A'];
    writeJsonAtomic(gated.ctx.paths.manifestPath, manifest);
    assert.match(gated.fail('manifest-ack', '--reason', 'Loop through the paused package').stderr, /cycle: A -> B -> A\./);
    delete manifest.packs[1].depends_on;
    writeJsonAtomic(gated.ctx.paths.manifestPath, manifest);
    gated.cli('manifest-ack', '--reason', 'A needs B first');
    const approved = gated.cli('resume', '--decision', 'Keep it', '--action', 'approve');
    assert.equal(approved.next.action, 'BLOCKED_DEPENDENCY');
    assert.equal(approved.next.pack_id, 'A');
    assert.match(approved.next.message, /^Pack A cannot start yet\. Run "grow-loop next"/);
    assert.equal(approved.next.question.title, '请先处理还没完成的前置包');
    const afterApproval = readJsonSafe(gated.ctx.paths.statePath);
    assert.equal(afterApproval.packs.B.started_at, null);
    assert.equal(afterApproval.packs.A.resolved_gates.AMBIGUITY.decision, 'Keep it');
    assert.equal(gated.cli('next').pack_id, 'B');

    // An inserted package may depend on a later one; the manifest check still rejects a cycle.
    const inserting = workspace([{ id: 'A', depends_on: ['B'] }, { id: 'B' }]);
    const file = path.join(inserting.repoDir, 'pack.json');
    const insert = (pack, ...args) => {
      writeJsonAtomic(file, pack);
      return ['pack', 'insert', '--file', file, ...args, '--reason', `Insert ${pack.id}`];
    };
    assert.deepEqual(inserting.cli(...insert({ id: 'X', depends_on: ['B'] }, '--before', 'A')).updated_dependencies, ['A']);
    assert.deepEqual(inserting.cli(...insert({ id: 'Y' }, '--after', 'B')).updated_dependencies, ['X', 'A']);
    assert.match(inserting.fail(...insert({ id: 'Z', depends_on: ['A'] }, '--after', 'B')).stderr, /cycle: X -> Y -> Z -> A -> X\./);
    // An unrelated insertion ahead of the active package leaves it in place.
    assert.equal(inserting.cli('status').active_pack_id, 'B');
    inserting.cli(...insert({ id: 'W', depends_on: [] }, '--before', 'X'));
    assert.equal(inserting.cli('status').active_pack_id, 'B');
    assert.deepEqual(readJsonSafe(inserting.ctx.paths.manifestPath).packs.map(({ id, depends_on }) => [id, depends_on]), [
      ['W', []], ['X', ['B', 'Y', 'W']], ['A', ['B', 'X', 'Y']], ['B', undefined], ['Y', ['B']]
    ]);
    assert.equal(inserting.cli('next').pack_id, 'B');
    // A single ID saved by an older workspace is extended, not split into characters.
    const legacy = workspace([{ id: 'A', depends_on: 'W1' }, { id: 'W1' }, { id: 'W' }, { id: '1' }]);
    const legacyFile = path.join(legacy.repoDir, 'pack.json');
    writeJsonAtomic(legacyFile, { id: 'X' });
    legacy.cli('pack', 'insert', '--file', legacyFile, '--before', 'A', '--reason', 'Insert X');
    assert.deepEqual(readJsonSafe(legacy.ctx.paths.manifestPath).packs[1].depends_on, ['W1', 'X']);

    // A forced init forgets commits, so a kept manifest that relied on one is rejected.
    const forced = workspace([{ id: 'A', depends_on: ['B'] }, { id: 'B' }]);
    forced.cli('record', 'external', '--pack', 'B', '--note', 'Shipped by hand');
    const kept = readJsonSafe(forced.ctx.paths.manifestPath);
    kept.packs.pop();
    writeJsonAtomic(forced.ctx.paths.manifestPath, kept);
    forced.cli('manifest-ack', '--reason', 'B is done');
    assert.equal(forced.cli('next').pack_id, 'A');
    assert.match(forced.fail('init', '--force').stderr, /Pack A depends on unknown pack B\./);
    assert.equal(readJsonSafe(forced.ctx.paths.statePath).packs.B.status, 'COMMITTED');
    // Replacing the manifest does not depend on the old config, even when it cannot be used.
    writeJsonAtomic(forced.ctx.paths.configPath, { ...forced.ctx.config, redaction: { extra_patterns: { broken: true } } });
    const replacement = path.join(forced.repoDir, 'replacement.json');
    writeJsonAtomic(replacement, { project: 'fresh', packs: [{ id: 'N' }] });
    assert.equal(forced.cli('init', '--force', '--manifest', replacement).ok, true);

    // New diagnostics use the workspace redaction patterns.
    const marker = 'fixture-private-marker';
    const hidden = workspace([{ id: 'A', depends_on: [`${marker}-1`, 'whole-id-secret'] }],
      { redaction: { extra_patterns: [marker, '^whole-id-secret$'] } });
    const blocked = hidden.cli('next');
    assert.equal(blocked.action, 'BLOCKED_DEPENDENCY');
    assert.doesNotMatch(JSON.stringify([blocked.message, blocked.blocked_packs, blocked.question]), new RegExp(`${marker}|whole-id-secret`));
    const leakedHandoff = path.join(hidden.repoDir, 'handoff.json');
    writeJsonAtomic(leakedHandoff, { project: 'x', upstream_source: 'plan', packs: [{ id: 'H', title: 'H', goal: 'H',
      depends_on: [`${marker}-3`], acceptance_criteria: [], open_questions: [], external_effects: [] }] });
    const importError = hidden.fail('import', '--handoff', leakedHandoff, '--reason', 'Append').stderr;
    assert.match(importError, /depends on unknown pack \[REDACTED:INTERNAL\]/);
    assert.doesNotMatch(importError, new RegExp(marker));
    writeJsonAtomic(leakedHandoff, { project: 'x', upstream_source: 'plan', packs: [{ id: 'whole-id-secret', title: 'H', goal: 'H',
      depends_on: [], acceptance_criteria: [], open_questions: [], external_effects: [], decisions: 'not a list' }] });
    const decisionError = hidden.fail('import', '--handoff', leakedHandoff, '--reason', 'Append').stderr;
    assert.match(decisionError, /Pack \[REDACTED:INTERNAL\] decisions must be an array\./);
    const secret = readJsonSafe(hidden.ctx.paths.manifestPath);
    secret.packs[0].depends_on = [`${marker}-2`];
    writeJsonAtomic(hidden.ctx.paths.manifestPath, secret);
    const rejected = hidden.fail('manifest-ack', '--reason', 'Point at another dependency').stderr;
    assert.match(rejected, /Pack A depends on unknown pack \[REDACTED:INTERNAL\]/);
    assert.doesNotMatch(rejected, new RegExp(marker));
  } finally {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workspace commands block on manifest changes until a reason is recorded', () => {
  const repoDir = makeTempDir('grow-loop-manifest-ack-');
  try {
    const manifest = {
      project: 'checkout',
      packs: [
        { id: 'A', acceptance_criteria: ['Refund is recorded'], tags: ['billing'] },
        { id: 'B' },
        { id: 'C' }
      ].map(startablePack)
    };
    const sourcePath = path.join(repoDir, 'source.json');
    writeJsonAtomic(sourcePath, manifest);
    const { state_dir } = runCli(['init', '--manifest', sourcePath], repoDir);
    const paths = getStatePaths(state_dir);
    const original = runCli(['status'], repoDir);
    const unchangedFiles = [paths.statePath, paths.manifestSnapshotPath, paths.eventsPath];
    const before = unchangedFiles.map((file) => fs.readFileSync(file, 'utf8'));
    const edited = {
      packs: [
        { id: 'B' },
        { id: 'A', acceptance_criteria: ['Refund and receipt are recorded'], access_token: 'dummy-value' },
        { id: 'D' }
      ].map(startablePack),
      project: 'payments'
    };
    writeJsonAtomic(paths.manifestPath, edited);
    const commands = [['init', '--force'], ['probe'], ['next'], ['dispatch'], ['verify'], ['lesson', 'add'], ['resume'], ['evidence']];
    const expected = {
      added_packs: ['D'],
      removed_packs: ['C'],
      order_changed: true,
      old_order: ['A', 'B', 'C'],
      new_order: ['B', 'A', 'D'],
      changed_packs: [{
        id: 'A',
        fields: [
          { field: 'acceptance_criteria', old_value: ['Refund is recorded'], new_value: ['Refund and receipt are recorded'] },
          { field: 'tags', old_value: ['billing'], new_value: null, new_missing: true },
          { field: 'access_token', old_value: null, new_value: '[REDACTED:SECRET]', old_missing: true }
        ]
      }],
      manifest_fields: [{ field: 'project', old_value: 'checkout', new_value: 'payments' }]
    };
    const ack = 'grow-loop manifest-ack --reason "<reason>"';
    for (const args of commands) {
      const blocked = runCliFailure(args, repoDir);
      assert.equal(blocked.status, 1);
      const result = JSON.parse(blocked.stdout);
      assert.equal(result.error, 'manifest_changed');
      assert.equal(result.ack_command, ack);
      assert.deepEqual(result.changes, expected);
    }
    assert.deepEqual(runCli(['status'], repoDir), {
      ...original,
      manifest_change_pending: { changes: expected, ack_command: ack }
    });
    for (const args of [[], ['--reason'], ['--reason', ''], ['--reason', '   ']]) {
      const invalid = runCliFailure(['manifest-ack', ...args], repoDir);
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /non-empty --reason/);
    }
    assert.deepEqual(unchangedFiles.map((file) => fs.readFileSync(file, 'utf8')), before);

    const reason = 'Include the receipt in refund acceptance';
    assert.deepEqual(runCli(['manifest-ack', '--reason', reason], repoDir).changes, expected);
    const event = readEvents(paths.eventsPath).at(-1);
    assert.equal(event.type, 'manifest_changed');
    assert.equal(event.source, 'manifest_ack');
    assert.equal(event.reason, reason);
    assert.deepEqual(event.changes, expected);
    assert.deepEqual(readJsonSafe(paths.manifestSnapshotPath), edited);
    assert.equal(runCli(['next'], repoDir).pack_id, 'A');

    // Object key order and whitespace have no effect on the comparison.
    fs.writeFileSync(paths.manifestPath, JSON.stringify({ project: edited.project, packs: edited.packs }), 'utf8');
    assert.equal(runCli(['status'], repoDir).manifest_change_pending, undefined);
    assert.match(runCli(['manifest-ack', '--reason', 'Check for edits'], repoDir).message, /no manifest changes/i);
    assert.equal(readEvents(paths.eventsPath).filter(({ type }) => type === 'manifest_changed').length, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('shell status and answer acknowledge a changed manifest, reject stale questions and resume with verbatim text', () => {
  const { repoDir, ctx } = setupCtx([
    { id: 'W1', title: '确认界面行为', open_questions: ['是否保留单选？'] },
    { id: 'W2', title: '验证界面行为', depends_on: ['W1'] }
  ]);
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const status = () => cli('status', '--format', 'shell');
  const answer = (question, option) => ['answer', '--question', question.id, '--option', option];
  try {
    const { question: gate } = cli('next');
    assert.equal(gate.kind, 'AMBIGUITY');
    assert.match(gate.body, /是否保留单选/);
    assert.deepEqual(status().question, gate);
    ctx.manifest.packs[0].acceptance_criteria = ['保留单选'];
    writeJsonAtomic(ctx.paths.manifestPath, ctx.manifest);
    const pending = status();
    assert.equal(pending.schema, 'grow-loop.status/1');
    assert.equal(pending.loop_status, 'RUNNING');
    assert.equal(pending.active_pack_id, 'W1');
    assert.deepEqual(pending.now, {
      pack_id: 'W1', phase: 'MANIFEST_CHANGED', waiting_for: 'human', reason: 'MANIFEST_CHANGED',
      next_command: pending.question.answer_command
    });
    assert.deepEqual(pending.packs, [
      { id: 'W1', title: '确认界面行为', status: 'PAUSED_FOR_HUMAN', tier: 'tier1', instance: 'tier1-cli',
        tier1_repairs: 0, tier2_repairs: 0, review_rounds: 0, tier1_reviews: 0, tier2_reviews: 0, passed_by: null,
        needs: [], inflight_run: null, commit: null, completed_externally: null, gate: 'AMBIGUITY' },
      { id: 'W2', title: '验证界面行为', status: 'PENDING', tier: null, instance: null,
        tier1_repairs: 0, tier2_repairs: 0, review_rounds: 0, tier1_reviews: 0, tier2_reviews: 0, passed_by: null,
        needs: [], inflight_run: null, commit: null, completed_externally: null, gate: null }
    ]);
    assert.deepEqual(pending.pending, {
      manifest_change: cli('status').manifest_change_pending, lesson_drafts: 0, open_todos: 0, in_round_tech_debt: 0
    });
    assert.deepEqual(JSON.parse(fail('next').stdout).question, pending.question);
    assert.deepEqual(status().question, pending.question);
    assert.equal(pending.question.options[0].label, '确认这些改动');
    assert.match(fail(...answer(gate, 'approve'), '--text', '同意').stderr, /重新运行 grow-loop status --format shell/);
    assert.match(fail(...answer(pending.question, 'confirm')).stderr, /非空的 --text/);

    ctx.manifest.packs[0].acceptance_criteria.push('核对键盘操作');
    writeJsonAtomic(ctx.paths.manifestPath, ctx.manifest);
    assert.match(fail(...answer(pending.question, 'confirm'), '--text', '过期回答').stderr, /已经变化/);
    const { question: latest } = status();
    assert.notEqual(latest.id, pending.question.id);
    const reason = '--补充验收\n确认键盘操作。  ';
    assert.equal(cli(...answer(latest, 'confirm'), `--text=${reason}`).ok, true);
    assert.equal(readEvents(ctx.paths.eventsPath).at(-1).details.answer_text, reason);
    assert.equal(status().pending.manifest_change, null);
    assert.match(fail(...answer(latest, 'confirm'), '--text', reason).stderr, /已经变化/);

    const reopened = status();
    assert.equal(reopened.now.reason, 'AMBIGUITY');
    assert.deepEqual(reopened.question.options.map(({ id, needs_text }) => [id, needs_text]), [['approve', true], ['abort', false]]);
    assert.match(fail(...answer(reopened.question, 'repair')).stderr, /没有该选项/);
    assert.match(fail(...answer(reopened.question, 'approve'), '--text', '   ').stderr, /非空的 --text/);
    const decision = '  按单选执行。\n键盘操作照旧。  ';
    const approval = cli(...answer(reopened.question, 'approve'), '--text', decision);
    assert.equal(approval.next.action, 'IMPLEMENT');
    assert.equal(readEvents(ctx.paths.eventsPath).find(({ type }) => type === 'gate_resumed').decision, decision);
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W1.resolved_gates.AMBIGUITY.decision, decision);
    assert.deepEqual(status().now, {
      pack_id: 'W1', phase: 'IMPLEMENT', waiting_for: 'coordinator', reason: null, next_command: 'grow-loop dispatch --dry-run'
    });
    const taskFile = path.join(cli('dispatch', '--dry-run').run_dir, 'task.md');
    const task = fs.readFileSync(taskFile, 'utf8').split('## 已经定了的')[1];
    assert.ok(task.includes(`\n${reason}\n`) && task.includes(`\n${decision}\n`));
    assert.equal(status().now.next_command, 'grow-loop dispatch');
    assert.equal(status().question, null);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('legacy workspaces seed a snapshot and internal manifest writes are audited immediately', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A' }]);
  try {
    const { paths } = ctx;
    fs.unlinkSync(paths.manifestSnapshotPath);
    const legacyManifest = { ...ctx.manifest, packs: [startablePack({ id: 'B' })] };
    writeJsonAtomic(paths.manifestPath, legacyManifest);
    const legacyNext = runCli(['next'], repoDir);
    assert.equal(legacyNext.pack_id, 'B');
    assert.equal(legacyNext.action, 'IMPLEMENT');
    assert.deepEqual(readJsonSafe(paths.manifestSnapshotPath), legacyManifest);
    assert.equal(readEvents(paths.eventsPath).some(({ type }) => type === 'manifest_changed'), false);

    const loaded = loadWorkspace(repoDir);
    const nextManifest = { ...loaded.manifest, packs: [...loaded.manifest.packs, { id: 'C' }] };
    const reason = 'Schedule a follow-up';
    const changes = writeManifestWithReason(loaded, nextManifest, reason, 'internal_test');
    assert.deepEqual(changes.added_packs, ['C']);
    assert.equal(changes.order_changed, false);
    assert.deepEqual(readJsonSafe(paths.manifestPath), nextManifest);
    assert.deepEqual(readJsonSafe(paths.manifestSnapshotPath), nextManifest);
    assert.deepEqual(readJsonSafe(paths.statePath).pack_order, ['B', 'C']);
    const event = readEvents(paths.eventsPath).at(-1);
    assert.equal(event.type, 'manifest_changed');
    assert.equal(event.source, 'internal_test');
    assert.equal(event.reason, reason);
    assert.deepEqual(runCli(['status'], repoDir).packs.map(({ id }) => id), ['B', 'C']);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('mid-loop pack commands audit insertions, pending tier overrides, scope and forwarded findings', () => {
  const { repoDir, ctx } = setupCtx([
    { id: 'A', scope_files: ['src/a.mjs'], estimated_files: 1 },
    { id: 'B', depends_on: ['A'], risk: 'high', estimated_files: 52, open_questions: ['保留旧入口？'] },
    { id: 'C', depends_on: ['A', 'B'] }
  ]);
  const { paths } = ctx;
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const definition = path.join(repoDir, 'pack.json');
  try {
    fs.writeFileSync(definition, '\uFEFF' + JSON.stringify(startablePack({ id: 'PRE', goal: '准备一份测试数据' })), 'utf8');
    const before = cli('pack', 'insert', '--file', definition, '--before', 'A', '--reason', '补前置数据');
    assert.deepEqual(before, { ok: true, pack_id: 'PRE', position: 'before', anchor_id: 'A', index: 0, updated_dependencies: ['A'] });
    assert.equal(cli('next').pack_id, 'PRE');

    writeJsonAtomic(definition, startablePack({ id: 'MID', goal: '核对回执' }));
    assert.match(fail('pack', 'insert', '--file', definition, '--before', 'PRE', '--reason', '前插').stderr, /Use --after PRE/);
    const after = cli('pack', 'insert', '--file', definition, '--after', 'A', '--reason', '先核对回执');
    assert.deepEqual(after, { ok: true, pack_id: 'MID', position: 'after', anchor_id: 'A', index: 2, updated_dependencies: ['B', 'C'] });

    cli('pack', 'tier', '--id', 'B', '--tier', 'tier1', '--reason', '人工确认采用一档');
    assert.equal(readJsonSafe(paths.statePath).packs.B.current_tier, null);
    cli('pack', 'scope', '--id', 'A', '--add', 'src/a.mjs,src/b.mjs', '--add', 'src/c.mjs', '--reason', '补齐授权文件');
    cli('forward', '--from', 'A', '--to', 'B', '--text', '检查旧客户端', '--reason', 'B 负责兼容性');
    const manifest = readJsonSafe(paths.manifestPath);
    assert.deepEqual(manifest.packs.map(({ id, depends_on }) => [id, depends_on]), [
      ['PRE', undefined], ['A', ['PRE']], ['MID', ['A']], ['B', ['A', 'MID']], ['C', ['A', 'B', 'MID']]
    ]);
    assert.deepEqual(manifest.packs[1].scope_files, ['src/a.mjs', 'src/b.mjs', 'src/c.mjs']);
    assert.equal(manifest.packs[1].estimated_files, 3);
    assert.equal(manifest.packs[3].tier, 'tier1');
    assert.deepEqual(readJsonSafe(paths.manifestSnapshotPath), manifest);
    assert.equal(cli('status').manifest_change_pending, undefined);
    const audited = readEvents(paths.eventsPath).filter(({ type }) => type === 'manifest_changed');
    assert.deepEqual(audited.map(({ source, reason }) => [source, reason]), [
      ['pack_insert', '补前置数据'], ['pack_insert', '先核对回执'], ['pack_tier', '人工确认采用一档'],
      ['pack_scope', '补齐授权文件'], ['forward', 'B 负责兼容性']
    ]);
    assert.deepEqual(audited[1].details.updated_dependencies, ['B', 'C']);
    assert.equal(audited[1].details.anchor_id, 'A');

    for (const id of ['PRE', 'A', 'MID']) {
      assert.equal(cli('next').pack_id, id);
      cli('record', 'commit', '--sha', '123456789');
    }
    const split = cli('next');
    assert.equal(split.gate.reason, ALLOWED_GATE_REASONS.BLAST_RADIUS_SPLIT);
    assert.match(split.question.body, /一档/);
    assert.doesNotMatch(split.question.body, /二档/);
    assert.equal(cli('resume', '--decision', '批准按现有范围继续').next.gate.reason, ALLOWED_GATE_REASONS.AMBIGUITY);
    cli('resume', '--decision', '保留旧入口');
    assert.equal(cli('next').tier, 'tier1');
    assert.match(readJsonSafe(paths.statePath).packs.B.blast_radius.reasons.join(' '), /manual tier=tier1/);

    manifest.packs[3].acceptance_criteria = ['旧客户端仍能打开'];
    writeJsonAtomic(paths.manifestPath, manifest);
    assert.equal(JSON.parse(fail('pack', 'tier', '--id', 'B', '--tier', 'tier2', '--reason', '待确认').stdout).error, 'manifest_changed');
    cli('manifest-ack', '--reason', '验收覆盖旧入口');
    const ack = readEvents(paths.eventsPath).at(-1);
    assert.equal(ack.reason, '验收覆盖旧入口');
    assert.equal(ack.changes.changed_packs[0].fields[0].field, 'acceptance_criteria');

    const task = (...args) => fs.readFileSync(path.join(cli('dispatch', '--dry-run', ...args).run_dir, 'task.md'), 'utf8');
    assert.match(task(), /## 转来的发现\n- 来源包 A。原因：B 负责兼容性\n  检查旧客户端/);
    cli('record', 'implement', '--failed');
    const repair = task();
    assert.match(repair, /REPAIR/);
    assert.match(repair, /## 转来的发现/);
    assert.match(repair, /旧客户端仍能打开/);
    assert.doesNotMatch(task('--stage', 'review'), /转来的发现|超范围没改/);

    writeJsonAtomic(definition, { id: 'LATE', depends_on: [] });
    assert.match(fail('pack', 'insert', '--file', definition, '--before', 'MID', '--reason', '前插').stderr, /Use --after MID/);
    cli('pack', 'insert', '--file', definition, '--after', 'PRE', '--reason', '记录独立后续工作');
    const updated = readJsonSafe(paths.manifestPath);
    assert.deepEqual(updated.packs.find(({ id }) => id === 'LATE').depends_on, []);
    assert.deepEqual(updated.packs.find(({ id }) => id === 'A').depends_on, ['PRE']);
    assert.equal(cli('status').active_pack_id, 'B');
    for (const args of [
      ['pack', 'tier', '--id', 'A', '--tier', 'tier2'],
      ['pack', 'scope', '--id', 'A', '--add', 'src/d.mjs'],
      ['forward', '--to', 'A', '--text', '新发现']
    ]) assert.match(fail(...args, '--reason', '尝试改已完成的包').stderr, /already committed/);
    assert.deepEqual(readJsonSafe(paths.manifestPath), updated);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('out-of-scope todos can be added, expanded, forwarded and dismissed with an audit trail', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', estimated_files: 9 }, { id: 'B' }]);
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  try {
    delete ctx.state.todos;
    saveState(ctx.stateDir, ctx.state);
    assert.deepEqual(cli('todo', 'list').todos, []);
    for (const args of [
      ['pack', 'insert', '--file', 'pack.json', '--after', 'A'],
      ['pack', 'tier', '--id', 'A', '--tier', 'tier2'],
      ['pack', 'scope', '--id', 'A', '--add', 'lib.mjs'],
      ['forward', '--to', 'B', '--text', '检查参数'],
      ['todo', 'add', '--pack', 'A', '--text', '检查参数'],
      ['todo', 'dismiss', '--todo', 'T001']
    ]) assert.match(fail(...args, '--reason', '  ').stderr, /non-empty --reason/);

    const add = (content) => cli('todo', 'add', '--pack', 'A', '--text', content, '--reason', '指挥手动记录').todo;
    const expanded = add('src/lib.mjs：补参数检查');
    const forwarded = add('src/client.mjs：补兼容性');
    const dismissed = add('src/retry.mjs：检查超时');
    assert.equal(expanded.run_id, null);
    assert.equal(expanded.pack_id, 'A');
    assert.deepEqual(cli('status').open_todos.map(({ id }) => id), [expanded.id, forwarded.id, dismissed.id]);
    assert.deepEqual(readJsonSafe(ctx.paths.manifestPath), ctx.manifest);

    assert.match(fail('forward', '--to', 'B', '--text', '检查参数', '--todo', forwarded.id, '--reason', '选一个').stderr, /exactly one/);
    cli('pack', 'scope', '--id', 'A', '--add', 'src/lib.mjs', '--todo', expanded.id, '--reason', '归到本包');
    cli('forward', '--to', 'B', '--todo', forwarded.id, '--reason', '交给 B');
    cli('todo', 'dismiss', '--todo', dismissed.id, '--reason', '现有逻辑覆盖');
    assert.match(fail('todo', 'dismiss', '--todo', expanded.id, '--reason', '重复关闭').stderr, /already expanded/);
    assert.deepEqual(cli('todo', 'list').todos.map(({ status, target_pack_id }) => [status, target_pack_id]), [
      ['expanded', 'A'], ['forwarded', 'B'], ['dismissed', undefined]
    ]);
    assert.deepEqual(cli('status').open_todos, []);
    const [a, b] = readJsonSafe(ctx.paths.manifestPath).packs;
    assert.equal(a.estimated_files, 9);
    assert.deepEqual(b.forwarded_findings[0], {
      from_pack_id: 'A', content: forwarded.content, reason: '交给 B', at: b.forwarded_findings[0].at
    });
    assert.ok(Number.isFinite(Date.parse(b.forwarded_findings[0].at)));
    const events = readEvents(ctx.paths.eventsPath);
    assert.equal(events.filter(({ type, reason }) => type === 'todo_added' && reason === '指挥手动记录').length, 3);
    assert.equal(events.find(({ source }) => source === 'pack_scope').details.todo_id, expanded.id);
    assert.equal(events.find(({ source }) => source === 'forward').details.todo_id, forwarded.id);
    assert.equal(events.at(-1).type, 'todo_dismissed');
    assert.equal(events.at(-1).reason, '现有逻辑覆盖');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('pack scope rejects directories before changing scope, state or a todo', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['src/a.mjs'] }]);
  try {
    fs.mkdirSync(path.join(repoDir, 'fixtures', 'nested'), { recursive: true });
    const { todo } = runCli(['todo', 'add', '--pack', 'A', '--text', '补测试', '--reason', '待确认范围'], repoDir);
    const { manifestPath, manifestSnapshotPath, statePath, eventsPath } = ctx.paths;
    const tracked = [manifestPath, manifestSnapshotPath, statePath, eventsPath];
    const snapshot = () => tracked.map((file) => fs.readFileSync(file, 'utf8'));
    const before = snapshot();

    for (const [directory, additions] of [
      ['tests/', ['--add', 'tests/']],
      ['missing\\', ['--add=missing\\']],
      ['fixtures\\nested', ['--add', 'fixtures\\nested']],
      ['fixtures', ['--add', 'src/good.mjs,fixtures']],
      ['fixtures', ['--add', 'src/good.mjs', '--add', 'fixtures']]
    ]) {
      const failure = runCliFailure([
        'pack', 'scope', '--id', 'A', ...additions, '--todo', todo.id, '--reason', '补具体文件'
      ], repoDir);
      assert.equal(failure.status, 1);
      assert.ok(failure.stderr.includes(`「${directory}」是目录，请列出具体文件。`), failure.stderr);
      assert.deepEqual(snapshot(), before);
    }
    assert.deepEqual(runCli(['todo', 'list'], repoDir).todos.map(({ id, status }) => [id, status]), [[todo.id, 'open']]);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('running Codex dispatch keeps its task and route while final markdown produces open todos', async () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['src/a.mjs'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const ready = path.join(repoDir, 'executor-ready');
  const release = path.join(repoDir, 'executor-release');
  const mock = path.join(repoDir, 'mock-codex.cjs');
  const finalPath = path.join(repoDir, 'mock-response.md');
  const final = [
    '## Summary', '- Other: ignore this', '```md', '## 超范围没改', '- Fenced: ignore this', '## 没做完', '示例', '```',
    '### 超范围没改', '- src/out.mjs：抽取共享校验', '', '无效行', '- 未说明：',
    '## 超范围没改（2 项）', '1. 补异常处理', '* src/another.mjs: 补异常处理', '- [ ] 暂无。',
    '## Other', '- Outside: ignore this',
    '超范围没改的补充', '---', '- 记录跨包依赖', '- **没有**'
  ].join('\r\n');
  try {
    fs.writeFileSync(finalPath, final, 'utf8');
    fs.writeFileSync(mock, `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('fixture-codex 1.0'); process.exit(0); }
      process.stdin.resume();
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'running-executor-session' }));
      fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(release)})) return;
        clearInterval(timer);
        fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], fs.readFileSync(${JSON.stringify(finalPath)}, 'utf8'));
        console.log(JSON.stringify({ thread_id: 'old-executor-session' }));
      }, 25);
    `);
    ctx.config.executors['tier1-cli'] = { kind: 'codex', executable: process.execPath, prefix_args: [mock] };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');
    cli('record', 'implement', '--failed', '--session-id', 'old-executor-session');
    const running = promisify(execFile)(process.execPath, [CLI_PATH, 'dispatch', '--resume', '--timeout', '20'], {
      cwd: repoDir, encoding: 'utf8', env: { ...process.env, GROW_LOOP_STATE_DIR: '' }
    });
    // Attach before polling so a failing mock cannot cause an unhandled rejection.
    running.catch(() => {});
    try {
      for (let i = 0; i < 200 && !fs.existsSync(ready); i++) await delay(25);
      assert.ok(fs.existsSync(ready), 'Codex fixture did not start');
      const pending = () => readJsonSafe(ctx.paths.statePath).packs.A.inflight_run?.session_id;
      for (let i = 0; i < 200 && pending() !== 'running-executor-session'; i++) await delay(25);
      assert.equal(cli('status').packs[0].inflight_run.session_id, 'running-executor-session');
      const shell = cli('status', '--format', 'shell');
      assert.equal(shell.now.waiting_for, 'executor');
      assert.equal(shell.now.next_command, null);
      assert.deepEqual(shell.packs[0].inflight_run, { stage: 'implement', started_at: readJsonSafe(ctx.paths.statePath).packs.A.inflight_run.started_at });
      cli('pack', 'tier', '--id', 'A', '--tier', 'tier2', '--reason', '切到二档接力');
      cli('pack', 'scope', '--id', 'A', '--add', 'src/b.mjs', '--reason', '补齐下一次任务的范围');
      cli('todo', 'add', '--pack', 'A', '--text', '独立待办', '--reason', '任务运行中补记');
    } finally {
      fs.writeFileSync(release, 'release');
      await running;
    }
    const run = JSON.parse((await running).stdout);
    assert.equal(run.transition.outcome, 'ready_for_verify');
    assert.equal(run.warnings.length, 4);
    assert.ok(run.warnings.includes('执行者的完成说明缺：原因、怎么解决的、怎么验证的。'));
    const task = fs.readFileSync(path.join(run.run_dir, 'task.md'), 'utf8');
    assert.match(task, /REPAIR \(tier1 attempt 1\)/);
    assert.match(task, /`## 超范围没改`.*`- 位置：说明`/);
    assert.match(task, /`## 没做完`，下面固定写两行/);
    assert.doesNotMatch(task, /src\/b\.mjs/);
    const persisted = readJsonSafe(ctx.paths.statePath).packs.A;
    assert.equal(persisted.current_tier, 'tier2');
    assert.equal(persisted.active_instance, 'tier2-cli');
    assert.equal(persisted.last_session_id, null);
    assert.equal(persisted.inflight_run, null);
    assert.equal(persisted.escalated, true);
    assert.match(persisted.escalation_reason, /切到二档接力/);
    assert.equal(persisted.tier1_repairs, 1);
    assert.equal(persisted.tier2_repairs, 0);

    const todos = cli('status').open_todos;
    assert.deepEqual(todos.map(({ pack_id, run_id, content, status }) => [pack_id, run_id, content, status]), [
      ['A', null, '独立待办', 'open'], ['A', run.run_id, 'src/out.mjs：抽取共享校验', 'open'],
      ['A', run.run_id, '未说明：', 'open'], ['A', run.run_id, '补异常处理', 'open'],
      ['A', run.run_id, 'src/another.mjs: 补异常处理', 'open'], ['A', run.run_id, '记录跨包依赖', 'open']
    ]);
    const completed = readEvents(ctx.paths.eventsPath).find(({ type }) => type === 'implement_completed');
    assert.equal(completed.instance, 'tier1-cli');
    assert.equal(completed.tier, 'tier1');

    cli('record', 'verify', '--failed', '--summary', '准备下一份修复任务');
    const preview = cli('dispatch', '--dry-run', '--resume');
    assert.equal(preview.dry_run.instance_id, 'tier2-cli');
    assert.match(fs.readFileSync(path.join(preview.run_dir, 'task.md'), 'utf8'), /src\/b\.mjs/);
    const review = runCliFailure(['dispatch', '--stage', 'review', '--instance', 'tier1-cli'], repoDir);
    assert.equal(review.status, 1);
    assert.match(review.stderr, /审查员「tier1-cli」写过这个包的代码，不能审自己写的。/);
    assert.deepEqual(cli('status').open_todos, todos);

    cli('pack', 'tier', '--id', 'A', '--tier', 'tier1', '--reason', '一档再核对一次');
    assert.equal(cli('record', 'implement', '--failed').outcome, 'repair_tier1');
    assert.equal(cli('record', 'implement', '--failed').attempt, 2);
    assert.equal(cli('status').packs[0].repairs, '2/2');
    cli('pack', 'tier', '--id', 'A', '--tier', 'tier1', '--reason', '复核原档位');
    assert.equal(cli('record', 'implement', '--failed').outcome, 'paused_budget_exceeded');
    assert.equal(cli('status').packs[0].repairs, '2/2');

    assert.match(runCliFailure(['resume', '--action', 'retry'], repoDir).stderr, /BUDGET_EXCEEDED/);
    cli('resume', '--action', 'repair', '--decision', '允许再修一次');
    fs.writeFileSync(finalPath, '## 没做完：无\n### 超范围没改（0 项）\n- 无\n- 没有\n- 暂无。', 'utf8');
    const emptyReport = cli('dispatch');
    assert.equal(emptyReport.transition.outcome, 'ready_for_verify');
    assert.ok(emptyReport.warnings.some((warning) => warning.includes('未解析出待办')));
    assert.deepEqual(cli('status').open_todos, todos);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('unfinished report ignores explicit empty replies and keeps empty or substantive sections blocking', () => {
  for (const word of ['无', '没有。', '暂无！']) {
    assert.equal(parseImplementBlockedReason(`## 没做完\n\n${word}\n`), null);
    assert.equal(parseImplementBlockedReason(`## 没做完：${word} ##\n`), null);
  }
  const emptyItems = '- 无\n* 没有。\n1. 暂无\n+ [x] **没有**。\n  - [ ] __暂无。__';
  assert.equal(parseImplementBlockedReason(`## 没做完\n${emptyItems}\n`), null);
  assert.equal(parseImplementBlockedReason('## 没做完：缺少验收数据\n\n## 进度\n已检查'), '缺少验收数据');
  const mixedItems = '- 无\n- [ ] **仍需验证回放**';
  assert.equal(parseImplementBlockedReason(`## 没做完\n${mixedItems}`), mixedItems);
  assert.equal(parseImplementBlockedReason('没做完: 无\n===\n'), null);
  assert.equal(parseImplementBlockedReason('## 没做完\n\n## 进度\n已检查'), '执行者没写原因');
  assert.equal(parseImplementBlockedReason('## 没做完\n暂无可用的数据文件。'), '暂无可用的数据文件。');
  assert.equal(parseImplementBlockedReason('## 没做完：无\n## 没做完\n还差测试'), '还差测试');
});

test('an unfinished report keeps where the executor is stuck and what a person has to do', () => {
  assert.deepEqual(parseBlockedParts('- 卡在哪：src/a.mjs 不在范围\n- 需要人做什么：把 src/a.mjs 加进范围'), {
    stuck_at: 'src/a.mjs 不在范围', human_action: '把 src/a.mjs 加进范围'
  });
  assert.deepEqual(parseBlockedParts('**卡在哪**: 缺测试账号\n1. 需要你做什么：无\n- 需要人做什么：提供测试账号'), {
    stuck_at: '缺测试账号', human_action: '提供测试账号'
  });
  assert.deepEqual(parseBlockedParts('缺少验收数据'), {});

  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['src/a.mjs'] }], {
    redaction: { extra_patterns: ['fixture-private-marker'] }
  });
  const cli = (...args) => runCli(args, repoDir);
  try {
    cli('next');
    const reason = '- 卡在哪：接口地址 fixture-private-marker 连不上\n- 需要人做什么：给一个能连的测试地址';
    const paused = cli('record', 'implement', '--blocked', reason);
    assert.equal(paused.outcome, 'paused_executor_blocked');
    const gate = readJsonSafe(ctx.paths.statePath).packs.A.gate;
    assert.equal(gate.stuck_at, '接口地址 [REDACTED:INTERNAL] 连不上');
    assert.equal(gate.human_action, '给一个能连的测试地址');
    const body = cli('status', '--format', 'shell').question.body;
    assert.ok(body.includes('卡在哪：接口地址 [REDACTED:INTERNAL] 连不上\n需要你做什么：给一个能连的测试地址'));
    assert.ok(!body.includes('执行者没写「需要人做什么」'));

    // The second line stays visible when the first one fills the stored summary.
    cli('resume', '--action', 'retry');
    const long = `- 卡在哪：${'很长的说明'.repeat(200)}\n- 需要人做什么：确认用哪个账号`;
    cli('record', 'implement', '--blocked', long);
    assert.ok(cli('status', '--format', 'shell').question.body.includes('需要你做什么：确认用哪个账号'));

    // A gate saved before the two fields existed is read from its summary.
    const state = readJsonSafe(ctx.paths.statePath);
    delete state.packs.A.gate.stuck_at;
    delete state.packs.A.gate.human_action;
    state.packs.A.gate.summary = '- 卡在哪：旧记录\n- 需要人做什么：看旧记录';
    saveState(ctx.stateDir, state);
    assert.ok(cli('status', '--format', 'shell').question.body.includes('卡在哪：旧记录\n需要你做什么：看旧记录'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('completion notes reach the review brief and the evidence pack next to the loop verification', () => {
  assert.deepEqual(parseCompletionNote('# 进度\n## 原因\n旧版不查验收。\n\n## 怎么解决的：\n- 加了检查\n## 怎么验证的\n无\n## 超范围没改\n- a：b'), {
    note: { reason: '旧版不查验收。', solution: '- 加了检查' }, missing: ['怎么验证的']
  });
  assert.deepEqual(parseCompletionNote(null), { note: {}, missing: ['原因', '怎么解决的', '怎么验证的'] });
  assert.deepEqual(parseCompletionNote('### 原因：缺少空值检查\n## 怎么解决的\n- 无\n## 怎么验证的\n```sh\n## 不是标题\nnpm test\n```\n## 超范围没改\n- a：b'), {
    note: { reason: '缺少空值检查', verification: '```sh\n## 不是标题\nnpm test\n```' }, missing: ['怎么解决的']
  });
  assert.deepEqual(parseCompletionNote('原因\n----\n旧版漏了\n\n怎么解决的\n=====\n加检查\n## 怎么验证的\n```\n```'), {
    note: { reason: '旧版漏了', solution: '加检查' }, missing: ['怎么验证的']
  });

  const { repoDir, ctx } = setupCtx([{ id: 'A', title: '补检查', scope_files: ['src/a.mjs'] }], {
    redaction: { extra_patterns: ['fixture-private-marker'] }
  });
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const noteFile = path.join(repoDir, 'final.md');
  try {
    fs.writeFileSync(noteFile, '## 原因\n旧版不查 fixture-private-marker 的验收。\n\n## 怎么解决的\n开工前加一道检查。\n', 'utf8');
    cli('next');
    assert.match(fail('record', 'implement', '--blocked', '缺数据', '--note-file', noteFile).stderr, /--note-file only with --passed/);
    assert.match(fail('record', 'implement', '--passed', '--note-file', path.join(repoDir, 'missing.md')).stderr, /readable Markdown/);
    const done = cli('record', 'implement', '--passed', '--summary', '已补检查', '--note-file', noteFile);
    assert.equal(done.outcome, 'ready_for_verify');
    assert.deepEqual(done.warnings, ['执行者的完成说明缺：怎么验证的。']);
    assert.deepEqual(readJsonSafe(ctx.paths.statePath).packs.A.completion_note, {
      reason: '旧版不查 [REDACTED:INTERNAL] 的验收。', solution: '开工前加一道检查。', missing: ['怎么验证的']
    });
    const completed = readEvents(ctx.paths.eventsPath).find(({ type }) => type === 'implement_completed');
    assert.equal(completed.completion_note.solution, '开工前加一道检查。');

    cli('record', 'verify', '--passed', '--allow-self-report', '--command', 'npm test', '--summary', '全过');
    const review = fs.readFileSync(path.join(cli('dispatch', '--dry-run').run_dir, 'task.md'), 'utf8');
    assert.match(review, /## 执行者的完成说明\n### 原因\n```text\n旧版不查 \[REDACTED:INTERNAL\] 的验收。\n```/);
    assert.match(review, /### 怎么验证的\n执行者没写。/);
    assert.match(review, /## loop 自己跑的验证\n- 结果：通过（自报）\n- 命令：`npm test`/);

    const evidence = fs.readFileSync(cli('evidence').path, 'utf8');
    assert.match(evidence, /### 7\. 每包完成说明\n\n#### A · 补检查\n\n- 原因：旧版不查 \[REDACTED:INTERNAL\] 的验收。\n- 怎么解决的：开工前加一道检查。\n- 怎么验证的：执行者没写\n- loop 验证：PASS · 自报 · `npm test`/);

    // A verification from before the latest implementation does not vouch for it.
    const ctx2 = setupCtx([{ id: 'B', title: '第二包', scope_files: ['src/b.mjs'] }]);
    const cli2 = (...args) => runCli(args, ctx2.repoDir);
    try {
      cli2('next');
      const quiet = cli2('record', 'implement', '--passed', '--summary', '第一次');
      assert.deepEqual(quiet.warnings, ['没有登记完成说明：把原因、怎么解决的、怎么验证的写进文件，用 --note-file 传入。']);
      cli2('record', 'verify', '--failed', '--summary', '断言没过');
      const blockedNote = path.join(ctx2.repoDir, 'blocked.md');
      fs.writeFileSync(blockedNote, '## 没做完\n- 卡在哪：缺数据\n- 需要人做什么：给数据\n', 'utf8');
      assert.match(runCliFailure(['record', 'implement', '--passed', '--note-file', blockedNote], ctx2.repoDir).stderr, /--blocked/);
      cli2('record', 'implement', '--passed', '--summary', '修好了', '--note-file', noteFile);
      const second = fs.readFileSync(cli2('evidence').path, 'utf8');
      assert.match(second, /#### B · 第二包\n\n- 原因：旧版不查 fixture-private-marker 的验收。/);
      assert.match(second, /- loop 验证：这一轮还没验证/);
    } finally {
      fs.rmSync(ctx2.repoDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('report counts packages, repairs, verifications and missing notes straight from the ledger', () => {
  const { repoDir, ctx } = setupCtx([
    { id: 'A', title: '补检查', scope_files: ['src/a.mjs'] },
    { id: 'B', title: '写文档 fixture-private-marker', depends_on: ['A'] },
    { id: 'secret-pack', title: '收尾', depends_on: ['A', 'B'] }
  ], { redaction: { extra_patterns: ['fixture-private-marker', '^secret-pack$'] } });
  const cli = (...args) => runCli(args, repoDir);
  const report = () => execFileSync(process.execPath, [CLI_PATH, 'report'], {
    cwd: repoDir, encoding: 'utf8', env: { ...process.env, GROW_LOOP_STATE_DIR: '' }
  });
  try {
    const empty = report();
    assert.match(empty, /- 工作包 3 个：已提交 0，loop 外完成 0，进行中 0，等人 0，没开始 3（其中 2 个在等前置包）/);
    assert.match(empty, /- 机器验证：还没有验证记录/);
    assert.match(empty, /- 完成说明缺段：无/);

    cli('next');
    cli('record', 'implement', '--passed', '--summary', '第一次');
    cli('record', 'verify', '--failed', '--summary', '断言没过');
    const noteFile = path.join(repoDir, 'final.md');
    fs.writeFileSync(noteFile, '## 原因\n旧版不查验收。\n## 怎么解决的\n加检查。\n', 'utf8');
    cli('record', 'implement', '--passed', '--summary', '修好了', '--note-file', noteFile);
    cli('record', 'verify', '--passed', '--allow-self-report', '--command', 'npm test', '--summary', '全过');

    const text = report();
    const short = runCliText(['report','--brief'],repoDir);
    assert.match(short,/已完成 0\/3 包 · A 补检查 · 审查中/);
    assert.match(short,/验证自报通过/);
    assert.doesNotMatch(short,/实跑|技术债|核心想法|secret-pack|fixture-private-marker/);
    const events = readEvents(ctx.paths.eventsPath);
    assert.equal(events.filter(({ type, pack_id }) => type === 'implement_completed' && pack_id === 'A').length, 2);
    assert.equal(events.filter(({ type }) => type === 'verify_recorded').length, 2);
    assert.match(text, /- 工作包 3 个：已提交 0，loop 外完成 0，进行中 1，等人 0，没开始 2（其中 2 个在等前置包）/);
    assert.match(text, /- 当前：A「补检查」，审查中/);
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.A.repair_rounds, 1);
    assert.match(text, /- 返工：共 1 次（loop 让执行者回头修的轮数）；审查共 0 轮/);
    assert.match(text, /- 机器验证：最近一次 A 通过（自报，`npm test`）；累计登记 2 次：loop 实跑 0 次（含自动重跑共跑 0 遍）、自报 2 次/);
    assert.match(text, /- 完成说明缺段：A（缺：怎么验证的）/);
    assert.match(text, /\| A \| 审查中 \| 1 \| 一档审 0 次，二档审 0 次 \| 0 次 \| — \| — \|/);
    assert.match(text, /\| B \| 没开始 \| 0 \| 一档审 0 次，二档审 0 次 \| 0 次 \| — \| — \|/);
    assert.match(text, /\| \[REDACTED:INTERNAL\] \| 没开始 \| 0 \| 一档审 0 次，二档审 0 次 \| 0 次 \| — \| — \|/);
    assert.match(text, /- 丢弃的旧派单结果：无/);
    assert.ok(!text.includes('fixture-private-marker'));
    assert.ok(!text.includes('secret-pack'));
    assert.match(text, /以上数字由 `grow-loop report` 从 state\.json、events\.jsonl、manifest\.snapshot\.json、loop-lessons\/ 里的卡片和 tech-debt\.json 算出。/);
    assert.match(text, /### 错题本\n\n- 本子：`loop-lessons\/`（本项目在用 0 条）；共用：`[^`]+`（在用 0 条）\n- 这次新加：无\n- 每包用了哪几条：无\n- 等你点头共用：无\n- 这次停用：无\n/);
    assert.doesNotMatch(text, /教训草稿/);

    cli('record', 'external', '--pack', 'B', '--note', '文档另行写完');
    const external = report();
    assert.match(external, /- 工作包 3 个：已提交 0，loop 外完成 1，进行中 1，等人 0，没开始 1（其中 1 个在等前置包）/);
    assert.match(external, /\| B \| loop 外完成 \| 0 \| 一档审 0 次，二档审 0 次 \| 0 次 \| 在 loop 外完成：文档另行写完 \| — \|/);

    // An unacknowledged manifest edit does not change the numbers.
    const manifest = readJsonSafe(ctx.paths.manifestPath);
    manifest.packs[2].depends_on = [];
    writeJsonAtomic(ctx.paths.manifestPath, manifest);
    assert.match(report(), /没开始 1（其中 1 个在等前置包）/);
    writeJsonAtomic(ctx.paths.manifestPath, readJsonSafe(ctx.paths.manifestSnapshotPath));

    // Values already in the ledger follow redaction rules added later.
    const config = readJsonSafe(ctx.paths.configPath);
    config.redaction.extra_patterns.push('npm test');
    writeJsonAtomic(ctx.paths.configPath, config);
    assert.match(report(), /（自报，`\[REDACTED:INTERNAL\]`）/);

    const state = readJsonSafe(ctx.paths.statePath);
    state.loop_status = 'ABORTED';
    saveState(ctx.stateDir, state);
    const stopped = report();
    assert.match(runCliText(['report','--brief'],repoDir),/已终止 · 已完成 1\/3 包（外部 1）/);
    assert.match(stopped, /- 工作包 3 个：已提交 0，loop 外完成 1，已终止 2/);
    assert.match(stopped, /- 当前：已终止/);
    assert.match(stopped, /- 现在等你：无/);
    assert.match(stopped, /\| A \| 已终止 \|/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('chat reports stay bounded even with a hundred packages and long idea changes', () => {
  for (const size of [1,10,30,100]) {
    const {repoDir,ctx}=setupCtx(Array.from({length:size},(_,i)=>({id:'W'+(i+1),title:'业务'.repeat(160),scope_files:['a.txt']})));
    try {
      const report=()=>runCliText(['report','--brief'],repoDir).trim();
      runCli(['next'],repoDir);
      assert.ok(report().length<=80);
      const manifest=readJsonSafe(ctx.paths.manifestSnapshotPath);
      manifest.core_ideas={version:2,confirmed:true,items:[{id:'I1',text:'新版'.repeat(200)}],
        changed_at:'2026-12-21',reason:'变更原因',previous_items:['旧版'.repeat(200)]};
      for (const file of [ctx.paths.manifestPath,ctx.paths.manifestSnapshotPath]) writeJsonAtomic(file,manifest);
      const state=readJsonSafe(ctx.paths.statePath);
      for(const pack of Object.values(state.packs)) Object.assign(pack,{status:'COMMITTED',core_ideas_version:1,passed_by:{kind:'no_review'}});
      state.loop_status='COMPLETED';
      state.active_pack_id=null;
      saveState(ctx.stateDir,state);
      const final=report();
      assert.ok(final.length<=300);
      assert.match(final,/审查通过 0 包/);
      assert.match(final,/核心想法 v2/);
      assert.doesNotMatch(final,/变更原因|新版新版|旧版旧版|返工由你定/);
      if(size>3) assert.ok(final.includes(size+' 个包'));
      assert.equal(report(),final);
      assert.match(runCliText(['report'],repoDir),/变更原因/);
    } finally {fs.rmSync(repoDir,{recursive:true,force:true});}
  }
});

test('a pending package without its fields cannot record a result, and scope must name repository files', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['src/a.mjs'] }, { id: 'B', scope_files: ['src/b.mjs'] }]);
  const cli = (...args) => runCli(args, repoDir);
  try {
    assert.deepEqual(packNeeds({ goal: 'g', scope_files: ['../outside.mjs'], acceptance_criteria: ['x'] }, repoDir), ['scope_files']);
    assert.deepEqual(packNeeds({ goal: 'g', scope_files: ['../outside.mjs', 'src/new.mjs'], acceptance_criteria: ['x'] }, repoDir), []);
    assert.deepEqual(packNeeds({ goal: 'g', scope_files: [path.join(repoDir, 'src', 'in.mjs')], acceptance_criteria: ['x'] }, repoDir), []);

    // No exception for a run dispatched while pending: fill the fields, then record the result.
    cli('dispatch', '--pack', 'B');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.B.status, 'PENDING');
    const manifest = readJsonSafe(ctx.paths.manifestPath);
    manifest.packs[1].acceptance_criteria = [];
    writeJsonAtomic(ctx.paths.manifestPath, manifest);
    cli('manifest-ack', '--reason', 'Older manifest without criteria');
    assert.deepEqual(cli('status').packs[1].needs, ['acceptance_criteria']);
    assert.match(runCliFailure(['record', 'implement', '--pack', 'B', '--passed'], repoDir).stderr, /fill the package fields/);
    assert.match(runCliFailure(['dispatch', '--pack', 'B'], repoDir).stderr, /fill the package fields/);
    manifest.packs[1].acceptance_criteria = ['B works'];
    writeJsonAtomic(ctx.paths.manifestPath, manifest);
    cli('manifest-ack', '--reason', 'Restore B criteria');
    assert.equal(cli('record', 'implement', '--pack', 'B', '--passed', '--summary', 'done').outcome, 'ready_for_verify');

    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    assert.deepEqual(packNeeds({ goal: 'g', scope_files: ['src/'], acceptance_criteria: ['x'] }, repoDir), ['scope_files']);
    assert.deepEqual(packNeeds({ goal: 'g', scope_files: ['src'], acceptance_criteria: ['x'] }, repoDir), ['scope_files']);
    assert.deepEqual(packNeeds({ goal: 'g', scope_files: ['src', 'src/*.mjs'], acceptance_criteria: ['x'] }, repoDir), []);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
test('a Codex reply reporting unfinished implementation pauses with options and preserves scope todos', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['src/a.mjs'], co_change_files: ['src/companion.mjs'] }], {
    redaction: { extra_patterns: ['fixture-private-marker'] }
  });
  const cli = (...args) => runCli(args, repoDir);
  const saved = () => readJsonSafe(ctx.paths.statePath).packs.A;
  const mock = path.join(repoDir, 'mock-codex.cjs');
  const replyFile = path.join(repoDir, 'reply.md');
  const argsFile = path.join(repoDir, 'executor-args.json');
  const sessionId = 'fixture-blocked-codex-session';
  const reply = [
    '# 实现进度', '## 没做完', '', '  需要确认接口 fixture-private-marker', '',
    '- 还差接入测试', '', '## 超范围没改', '- src/shared.mjs：补共享校验'
  ].join('\r\n');
  const safeReason = '需要确认接口 [REDACTED:INTERNAL]\n\n- 还差接入测试';
  try {
    fs.writeFileSync(replyFile, reply, 'utf8');
    fs.writeFileSync(mock, `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('fixture-codex 1.0'); process.exit(0); }
      fs.readFileSync(0, 'utf8');
      fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
      if (args.includes('expired-thread')) { console.error('Session not found'); process.exit(1); }
      fs.copyFileSync(${JSON.stringify(replyFile)}, args[args.indexOf('--output-last-message') + 1]);
      console.log(JSON.stringify({ type: 'thread.started', thread_id: ${JSON.stringify(sessionId)} }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: args.includes('resume')
        ? { input_tokens: 2467469, cached_input_tokens: 2364863, output_tokens: 7295 }
        : { input_tokens: 2364956, cached_input_tokens: 2264374, output_tokens: 6031 } }));
      if (args.includes('--mock-infra')) console.error('Error: 429 rate_limit_exceeded');
      if (args.includes('--mock-infra') || args.includes('--mock-failed')) process.exitCode = 1;
    `);
    const executor = { kind: 'codex', executable: process.execPath, prefix_args: [mock] };
    ctx.config.executors = { 'tier1-cli': executor, 'tier2-cli': { kind: 'self' } };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');
    const run = cli('dispatch');
    assert.equal(run.result.exit_code, 0);
    assert.equal(run.transition.outcome, 'paused_executor_blocked');
    const brief = fs.readFileSync(path.join(run.run_dir, 'task.md'), 'utf8');
    assert.match(brief, /`## 没做完`，下面固定写两行/);
    assert.match(brief, /^- 卡在哪：/m);
    assert.match(brief, /^- 需要人做什么：/m);
    assert.match(brief, /不许删测试、放宽或注释掉断言、跳过测试，也不许用假数据或桩代码冒充完成/);
    assert.deepEqual(cli('status').open_todos.map(({ run_id, content }) => [run_id, content]), [
      [run.run_id, 'src/shared.mjs：补共享校验']
    ]);

    const shell = cli('status', '--format', 'shell');
    assert.equal(shell.now.phase, 'PAUSE_FOR_HUMAN');
    assert.equal(shell.now.waiting_for, 'human');
    assert.equal(shell.question.kind, 'EXECUTOR_BLOCKED');
    assert.match(shell.question.title, /没做完/);
    assert.ok(shell.question.body.includes(safeReason));
    assert.ok(shell.question.body.includes('执行者没写「需要人做什么」'));
    assert.equal(saved().gate.human_action, undefined);
    assert.match(shell.question.body, /grow-loop pack scope.*再选「接着写」/);
    assert.deepEqual(shell.question.options.map(({ id }) => id.split(':')[0]), [
      'continue', 'retry', 'approve', 'switch_instance', 'abort'
    ]);
    const options = Object.fromEntries(shell.question.options.map((option) => [option.id, option]));
    assert.equal(options.continue.label, '已扩范围或补好条件，让执行者接着写（不扣修复次数）');
    assert.equal(options.continue.needs_text, true);
    assert.equal(options.retry.label, '用当前实例从头重新执行');
    assert.equal(options.approve.label, '代码已写完，接受现有改动进入验证');
    assert.equal(shell.packs[0].tier1_repairs, 0);
    assert.equal(shell.packs[0].tier2_repairs, 0);
    assert.equal(shell.pending.lesson_drafts, 0);
    assert.equal(shell.packs[0].inflight_run, null);
    const events = readEvents(ctx.paths.eventsPath);
    const blocked = events.filter(({ type }) => type === 'implement_blocked');
    assert.deepEqual(blocked.map(({ run_id, instance, summary }) => [run_id, instance, summary]), [
      [run.run_id, 'tier1-cli', safeReason]
    ]);
    assert.ok(!events.some(({ type }) => type === 'implement_completed'));
    assert.equal(cli('dispatch').question.id, shell.question.id);
    const bypass = runCliFailure(['record', 'implement', '--passed'], repoDir);
    assert.equal(bypass.status, 1);
    assert.equal(JSON.parse(bypass.stdout).question.id, shell.question.id);
    assert.match(runCliFailure(['resume', '--action', 'commit'], repoDir).stderr, /--action continue, retry, approve, switch_instance or abort.*EXECUTOR_BLOCKED/);

    const answer = ['answer', '--question', shell.question.id, '--option', 'continue'];
    const missingText = runCliFailure(answer, repoDir);
    assert.equal(missingText.status, 1);
    assert.match(missingText.stderr, /非空的 --text/);
    const blankDecision = runCliFailure(['resume', '--action', 'continue', '--decision=  '], repoDir);
    assert.equal(blankDecision.status, 1);
    assert.match(blankDecision.stderr, /非空的 --decision/);
    assert.deepEqual(cli('status', '--format', 'shell').question, shell.question);

    cli('pack', 'scope', '--id', 'A', '--add', 'src/shared.mjs', '--reason', '允许补共享校验');
    const manifest = readJsonSafe(ctx.paths.manifestPath);
    manifest.packs[0].co_change_files.push('test/shared.test.mjs', 'src/shared.mjs');
    writeJsonAtomic(ctx.paths.manifestPath, manifest);
    cli('manifest-ack', '--reason', '补关联测试到清单');
    const decision = '可以改共享校验。\n把关联测试一起补上。';
    assert.equal(cli(...answer, '--text', decision).outcome, 'resumed_implement');
    const continued = cli('status', '--format', 'shell');
    assert.equal(continued.packs[0].status, 'IMPLEMENT');
    assert.equal(continued.packs[0].tier1_repairs, shell.packs[0].tier1_repairs);
    assert.equal(continued.packs[0].tier2_repairs, shell.packs[0].tier2_repairs);
    assert.equal(continued.pending.lesson_drafts, shell.pending.lesson_drafts);
    const pending = saved().continue_pending;
    assert.deepEqual(pending, {
      blocked_reason: safeReason, decision, at: saved().decisions.at(-1).at,
      added_scope: ['src/shared.mjs', 'test/shared.test.mjs']
    });
    assert.deepEqual(saved().decisions.at(-1), {
      gate_reason: 'EXECUTOR_BLOCKED', action: 'continue', decision, at: pending.at
    });
    assert.equal(saved().last_session_id, sessionId);
    const preview = cli('dispatch', '--dry-run');
    const task = fs.readFileSync(preview.dry_run.task_file, 'utf8');
    assert.match(task, /^# Work Package A · CONTINUE \(tier1\).*\n\n## 接着写\n/);
    const continuation = task.split('## Hard Constraints')[0];
    for (const value of [safeReason, decision, '- `src/shared.mjs`', '- `test/shared.test.mjs`', '接着把目标做完，已完成的部分不要重做']) {
      assert.ok(continuation.includes(value));
    }
    assert.doesNotMatch(continuation, /src\/(a|companion)\.mjs/);
    const resumeIndex = preview.dry_run.args.indexOf('resume');
    assert.ok(resumeIndex >= 0);
    assert.equal(preview.dry_run.args[resumeIndex + 1], sessionId);
    const override = cli('dispatch', '--dry-run', '--resume', 'explicit-fixture-session');
    assert.ok(override.dry_run.args.includes('explicit-fixture-session'));
    assert.deepEqual(saved().continue_pending, pending);

    fs.writeFileSync(replyFile, '## 没做完\n\n还差接口说明。', 'utf8');
    const stillBlocked = cli('dispatch');
    assert.equal(stillBlocked.run_id, preview.run_id);
    assert.match(runCliText(['report'], repoDir), /Codex（2 次）输入 2467469，非缓存输入 102606，缓存读取 2364863，输出 7295/);
    const evidence = fs.readFileSync(cli('evidence').path, 'utf8');
    assert.match(evidence, /Codex \| 102513 \| 2024 \| 100489 \| 1264 \|/);
    assert.equal(stillBlocked.transition.gate.summary, '还差接口说明。');
    const actualArgs = readJsonSafe(argsFile);
    assert.ok(actualArgs.includes('resume'));
    assert.equal(actualArgs[actualArgs.indexOf('resume') + 1], sessionId);
    assert.equal(saved().continue_pending, undefined);

    const retry = cli('resume', '--action', 'retry', '--decision', '范围已补齐');
    assert.equal(retry.outcome, 'resumed_implement');
    assert.equal(retry.active_instance, 'tier1-cli');
    assert.equal(cli('next').action, 'IMPLEMENT');

    executor.extra_args = ['--mock-failed'];
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    assert.equal(cli('dispatch').transition.outcome, 'repair_tier1');
    assert.ok(!readJsonSafe(argsFile).includes('resume'));
    const autoRepair = cli('dispatch', '--dry-run');
    assert.ok(autoRepair.dry_run.args.includes(sessionId));
    assert.ok(!cli('dispatch', '--dry-run', '--fresh').dry_run.args.includes('resume'));
    const expired = cli('dispatch', '--resume', 'expired-thread');
    assert.equal(expired.transition.outcome, 'resume_unavailable');
    assert.equal(saved().tier1_repairs, 1);
    assert.equal(saved().last_session_id, null);
    executor.extra_args = ['--mock-infra'];
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    assert.ok(!cli('dispatch', '--dry-run').dry_run.args.includes('resume'));
    assert.equal(cli('dispatch').transition.question.kind, 'INFRA_BLOCKED');
    assert.equal(readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'implement_blocked').length, 2);
    cli('resume', '--action', 'retry');

    delete executor.extra_args;
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    fs.writeFileSync(replyFile, '没做完\n---\n\n~~~md\n代码示例\n~~~\n## 进度\n已检查', 'utf8');
    const second = cli('dispatch');
    assert.equal(second.transition.gate.summary, '执行者没写原因');
    assert.match(fs.readFileSync(path.join(second.run_dir, 'task.md'), 'utf8'), /src\/shared\.mjs/);
    const afterRepair = cli('status', '--format', 'shell');
    assert.equal(afterRepair.packs[0].tier1_repairs, 1);
    assert.equal(afterRepair.packs[0].tier2_repairs, 0);
    // A failed implementation records no lesson.
    assert.equal(afterRepair.pending.lesson_drafts, 0);
    assert.equal(afterRepair.lessons.added, 0);
    assert.equal(cli('answer', '--question', second.question.id, '--option', 'approve').outcome, 'approved');
    assert.equal(cli('next').action, 'VERIFY');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('self implementation can report a block, switch executor, or abort', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A' }], {
    redaction: { extra_patterns: ['fixture-private-marker'] }
  });
  const cli = (...args) => runCli(args, repoDir);
  try {
    cli('next');
    const run = cli('dispatch');
    const reason = `需要 fixture-private-marker 授权。\n${'甲'.repeat(850)}原文末尾`;
    const conflicting = runCliFailure(['record', 'implement', '--passed', '--blocked', reason], repoDir);
    assert.equal(conflicting.status, 1);
    assert.match(conflicting.stderr, /--blocked.*--passed|--passed.*--blocked/);
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.A.inflight_run.run_id, run.run_id);

    const pause = cli('record', 'implement', '--blocked', reason);
    assert.equal(pause.outcome, 'paused_executor_blocked');
    assert.equal(pause.question.kind, 'EXECUTOR_BLOCKED');
    assert.match(pause.question.body, /需要 \[REDACTED:INTERNAL\] 授权/);
    assert.match(pause.question.body, /已截断/);
    assert.doesNotMatch(pause.question.body, /原文末尾/);
    assert.ok(pause.gate.summary.length <= 820);
    assert.equal(readJsonSafe(path.join(run.run_dir, 'result.json')).status, 'blocked');
    const event = readEvents(ctx.paths.eventsPath).find(({ type }) => type === 'implement_blocked');
    assert.equal(event.run_id, run.run_id);
    assert.equal(event.instance, 'tier1-cli');
    assert.equal(event.summary, pause.gate.summary);

    const alternate = pause.question.options.find(({ label }) => label.includes('tier1-backup'));
    const switched = cli('answer', '--question', pause.question.id, '--option', alternate.id);
    assert.equal(switched.outcome, 'switched_instance');
    assert.equal(switched.active_instance, 'tier1-backup');
    assert.equal(cli('next').action, 'IMPLEMENT');
    assert.equal(cli('dispatch').result.instance_id, 'tier1-backup');
    cli('record', 'implement', '--blocked', '仍缺少授权');
    const decision = '授权已补齐，接着做。';
    assert.equal(cli('resume', '--action', 'continue', '--decision', decision).outcome, 'resumed_implement');
    const continued = cli('dispatch');
    assert.equal(continued.result.status, 'host_action_required');
    const task = fs.readFileSync(continued.result.task_file, 'utf8');
    assert.match(task, /^# Work Package A · CONTINUE \(tier1\).*\n\n## 接着写\n/);
    assert.ok(task.includes('仍缺少授权'));
    assert.ok(task.includes(decision));
    assert.match(task, /### 新加进范围的文件\n无。/);
    cli('record', 'implement', '--blocked', '还要确认另一个条件');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.A.continue_pending, undefined);
    assert.equal(cli('resume', '--action', 'abort').outcome, 'aborted');
    const shell = cli('status', '--format', 'shell');
    assert.equal(shell.loop_status, 'ABORTED');
    assert.equal(shell.question, null);
    assert.equal(shell.packs[0].tier1_repairs, 0);
    assert.equal(shell.packs[0].tier2_repairs, 0);
    assert.equal(shell.pending.lesson_drafts, 0);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('continuing without a saved executor session warns and starts a fresh session', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['app.mjs'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const mock = path.join(repoDir, 'mock-codex.cjs');
  try {
    fs.writeFileSync(mock, `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('fixture-codex 1.0'); process.exit(0); }
      if (args.includes('resume')) process.exit(2);
      const task = fs.readFileSync(0, 'utf8');
      const continued = task.includes('## 接着写');
      fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], continued ? '已完成。' : '## 没做完\\n缺少授权。');
      if (continued) console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fresh-fixture-session' }));
    `);
    ctx.config.executors['tier1-cli'] = { kind: 'codex', executable: process.execPath, prefix_args: [mock] };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');
    const blocked = cli('dispatch');
    assert.equal(blocked.question.kind, 'EXECUTOR_BLOCKED');
    assert.equal(blocked.result.session_id, null);
    cli('answer', '--question', blocked.question.id, '--option', 'continue', '--text', '授权已补齐。');
    const continued = cli('dispatch');
    assert.ok(continued.warnings.some((warning) => warning.includes('没有可续的会话，本次会启动新会话')));
    assert.equal(continued.result.session_id, 'fresh-fixture-session');
    assert.equal(continued.transition.outcome, 'ready_for_verify');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.A.continue_pending, undefined);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a stored executor block with the original actions can still be answered', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['app.mjs'] }]);
  const cli = (...args) => runCli(args, repoDir);
  try {
    cli('next');
    const state = readJsonSafe(ctx.paths.statePath);
    const gate = {
      reason: 'EXECUTOR_BLOCKED', summary: '等待原有决定。', questions: [], recommended_action: null,
      allowed_resume_actions: ['retry', 'approve', 'switch_instance', 'abort'], created_at: '2026-01-01T00:00:00.000Z'
    };
    Object.assign(state.packs.A, { status: 'PAUSED_FOR_HUMAN', gate });
    saveState(ctx.stateDir, state);

    const { question } = cli('status', '--format', 'shell');
    assert.equal(question.kind, 'EXECUTOR_BLOCKED');
    assert.deepEqual([...new Set(question.options.map(({ id }) => id.split(':')[0]))], gate.allowed_resume_actions);
    const rejected = runCliFailure(['resume', '--action', 'continue', '--decision', '可以。'], repoDir);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /--action retry, approve, switch_instance or abort/);
    assert.deepEqual(readJsonSafe(ctx.paths.statePath).packs.A.gate, gate);
    assert.equal(cli('answer', '--question', question.id, '--option', 'approve').status, 'VERIFY');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('custom-cmd dispatch renders the model, captures full-log session IDs, and resumes with them', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['src/a.mjs'] }], {
    redaction: { extra_patterns: ['fixture-private-marker'] }
  });
  const cli = (...args) => runCli(args, repoDir);
  const mock = path.join(repoDir, 'mock-custom.cjs');
  const stdoutSession = 'from-stdout$&';
  const reply = '# Reply\nfixture-private-marker\n\n## 超范围没改\n- src/shared.mjs：补共享校验\n';
  const padding = 'x'.repeat(17 * 1024);
  const fallback = `stdout begins here\nfixture-private-marker\n${padding}\n`;
  try {
    fs.writeFileSync(mock, `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const [model, finalFile, ...args] = process.argv.slice(2);
      fs.readFileSync(0, 'utf8');
      assert.equal(model, 'fixture-model');
      assert.equal(process.env.JAVA_HOME, 'fixture-jdk');
      assert.equal(process.env.PATH.split(require('node:path').delimiter)[0], 'fixture-build-bin');
      assert.notEqual(process.env.TEST_ONLY_GROW_MARKER, 'verify-only');
      if (args.length === 0) {
        console.log(${JSON.stringify(`Session ID: ${stdoutSession}\nSession ID: later-stdout\n${padding}`)});
        console.error('Session ID: ignored-stderr');
        fs.writeFileSync(finalFile, ${JSON.stringify(reply)});
      } else {
        assert.deepEqual(args, ['--resume', ${JSON.stringify(stdoutSession)}, '--resume-model=fixture-model']);
        process.stdout.write(${JSON.stringify(fallback)});
        console.error('Session ID: from-stderr\\n' + ${JSON.stringify(padding)});
      }
    `);
    ctx.config.executors['tier1-cli'] = {
      kind: 'custom-cmd', executable: process.execPath, model: 'fixture-model',
      args: [mock, '{{model}}', '{{run_dir}}/reply.md'],
      read_only_args: ['--review-model={{model}}'],
      resume_args: ['--resume', '{{session_id}}', '--resume-model={{model}}'],
      session_id_pattern: 'Session ID: ([a-z$&-]+)',
      final_file: '{{run_dir}}/reply.md'
    };
    ctx.config.executors['review-cmd'] = { ...ctx.config.executors['tier1-cli'] };
    ctx.config.verification = {
      env: { JAVA_HOME: 'fixture-jdk', TEST_ONLY_GROW_MARKER: 'verify-only' }, path_prepend: ['fixture-build-bin']
    };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');

    const alias = runCliFailure(['dispatch', '--dry-run', '--stage', 'review', '--instance', 'review-cmd'], repoDir);
    assert.match(alias.stderr, /该程序参与过本包开发/);
    // Parameter rendering is only reachable for a separate reviewer.
    const independent = path.join(repoDir, 'reviewer.cmd');
    fs.writeFileSync(independent, '', { mode: 0o755 });
    ctx.config.executors['review-cmd'].executable = independent;
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    const review = cli('dispatch', '--dry-run', '--stage', 'review', '--instance', 'review-cmd', '--resume', 'review-session');
    assert.deepEqual(review.dry_run.args.slice(3), ['--review-model=fixture-model', '--resume', 'review-session', '--resume-model=fixture-model']);
    const preview = cli('dispatch', '--dry-run');
    assert.equal(preview.dry_run.args[1], 'fixture-model');
    assert.ok(preview.dry_run.args[2].endsWith('/reply.md'));

    const first = cli('dispatch');
    assert.equal(first.run_id, preview.run_id);
    assert.equal(first.transition.outcome, 'ready_for_verify');
    assert.equal(first.result.session_id, stdoutSession);
    assert.equal(first.result.final_md, path.join(first.run_dir, 'final.md'));
    assert.equal(fs.readFileSync(first.result.final_md, 'utf8'), reply.replace('fixture-private-marker', '[REDACTED:INTERNAL]'));
    assert.deepEqual(cli('status').open_todos.map(({ run_id, content, status }) => [run_id, content, status]), [
      [first.run_id, 'src/shared.mjs：补共享校验', 'open']
    ]);

    const resumed = cli('dispatch', '--resume');
    assert.equal(resumed.transition.outcome, 'ready_for_verify');
    assert.equal(resumed.result.session_id, 'from-stderr');
    assert.equal(resumed.result.final_md, path.join(resumed.run_dir, 'final.md'));
    assert.equal(fs.readFileSync(resumed.result.final_md, 'utf8'), fallback.replace('fixture-private-marker', '[REDACTED:INTERNAL]'));
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.A.last_session_id, 'from-stderr');
    const events = readEvents(ctx.paths.eventsPath);
    assert.deepEqual(events.filter(({ type }) => type === 'implement_completed')
      .map(({ executor_model, session_id }) => [executor_model, session_id]), [
      ['fixture-model', stdoutSession], ['fixture-model', 'from-stderr']
    ]);
    assert.ok(events.some(({ type, run_id, resumed_session }) =>
      type === 'dispatch_started' && run_id === resumed.run_id && resumed_session === stdoutSession));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('custom-cmd dispatch warns about model and session configuration and rejects invalid patterns', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['src/a.mjs'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const mock = path.join(repoDir, 'mock-custom.cjs');
  const cfg = {
    kind: 'custom-cmd', executable: process.execPath, args: [mock, '{{model}}'],
    resume_args: ['--resume={{session_id}}']
  };
  try {
    fs.writeFileSync(mock, `
      require('node:assert/strict').deepEqual(process.argv.slice(2), ['']);
      require('node:fs').readFileSync(0, 'utf8');
      console.log('Legacy stdout');
    `);
    ctx.config.executors['tier1-cli'] = cfg;
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');
    const preview = cli('dispatch', '--dry-run');
    assert.equal(preview.dry_run.args[1], '');
    const legacy = cli('dispatch');
    for (const { warnings } of [preview, legacy]) {
      assert.ok(warnings.some((warning) => warning.includes('执行记录里的模型会是空的')));
      assert.ok(warnings.some((warning) => warning.includes('拿不到会话号，--resume 会开新会话')));
    }
    assert.equal(legacy.result.status, 'completed');
    assert.equal(legacy.result.session_id, null);
    assert.equal(fs.readFileSync(legacy.result.final_md, 'utf8'), 'Legacy stdout\n');

    cfg.session_id_pattern = 'Session ID: ([a-z-]+)';
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    const missing = cli('dispatch');
    assert.equal(missing.result.session_id, null);
    assert.ok(missing.warnings.some((warning) => warning.includes('本次未匹配到会话号')));
    assert.ok(missing.warnings.every((warning) => !warning.includes('未配置 session_id_pattern')));

    for (const [pattern, flags, expected] of [
      ['(', [], /session_id_pattern.*valid regular expression/],
      ['Session ID: [a-z-]+', ['--dry-run'], /session_id_pattern.*capture group/]
    ]) {
      cfg.session_id_pattern = pattern;
      writeJsonAtomic(ctx.paths.configPath, ctx.config);
      const failure = runCliFailure(['dispatch', ...flags], repoDir);
      assert.equal(failure.status, 1);
      assert.match(failure.stderr, expected);
      assert.equal(readJsonSafe(ctx.paths.statePath).packs.A.inflight_run, null);
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Claude dispatch uses the last string result for redacted scope todos and unfinished work', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['src/a.mjs'] }], {
    redaction: { extra_patterns: ['fixture-private-marker'] }
  });
  const cli = (...args) => runCli(args, repoDir);
  const mock = path.join(repoDir, 'mock-claude.cjs');
  const reply = '# Last reply\nfixture-private-marker\n\n## 超范围没改\n- src/other.mjs：补测试\n';
  try {
    fs.writeFileSync(mock, `
      if (process.argv.includes('--version')) { console.log('fixture-claude 1.0'); process.exit(0); }
      require('node:fs').readFileSync(0, 'utf8');
      const emit = (event) => console.log(JSON.stringify(event));
      emit({ type: 'system', session_id: 'claude-session' });
      if (!process.argv.includes('--mock-no-final')) {
        emit({ type: 'result', result: 'First reply' });
        console.log('Not JSON');
        console.log('{malformed');
        const reply = process.argv.includes('--mock-blocked')
          ? '没做完\\n===\\n还差接口定义' : ${JSON.stringify(reply)};
        emit({ type: 'result', result: reply, usage: { output_tokens: 42 } });
      }
      emit({ type: 'assistant', result: 'Ignore this string' });
      emit({ type: 'result', result: { text: 'Ignore this object' } });
    `);
    const cfg = { kind: 'claude', executable: process.execPath, prefix_args: [mock], model: 'fixture-sonnet' };
    ctx.config.executors['tier1-cli'] = cfg;
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');
    const run = cli('dispatch');
    assert.equal(run.transition.outcome, 'ready_for_verify');
    assert.equal(run.result.session_id, 'claude-session');
    assert.deepEqual(run.result.usage, { output_tokens: 42 });
    assert.equal(run.result.final_md, path.join(run.run_dir, 'final.md'));
    assert.equal(fs.readFileSync(run.result.final_md, 'utf8'), reply.replace('fixture-private-marker', '[REDACTED:INTERNAL]'));
    const todos = cli('status').open_todos;
    assert.deepEqual(todos.map(({ run_id, content, status }) => [run_id, content, status]), [
      [run.run_id, 'src/other.mjs：补测试', 'open']
    ]);

    cfg.prefix_args = [mock, '--mock-no-final'];
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    const noFinal = cli('dispatch');
    assert.equal(noFinal.result.final_md, null);
    assert.equal(fs.existsSync(path.join(noFinal.run_dir, 'final.md')), false);
    assert.deepEqual(cli('status').open_todos, todos);

    cfg.prefix_args = [mock, '--mock-blocked'];
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    const blocked = cli('dispatch');
    assert.equal(blocked.transition.question.kind, 'EXECUTOR_BLOCKED');
    assert.equal(blocked.transition.gate.summary, '还差接口定义');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('blast-radius gate auto-routes >=25 files / cross_module to tier2 and pauses >=50 files + chained preflight gates', () => {
  const { repoDir, ctx } = setupCtx([
    {
      id: 'W01',
      title: 'Small single-module pack',
      risk: 'low',
      estimated_files: 8,
      cross_module: false
    },
    {
      id: 'W02',
      title: 'Cross-module pack',
      depends_on: ['W01'],
      risk: 'medium',
      estimated_files: 12,
      cross_module: true
    },
    {
      id: 'W03',
      title: 'Mega pack with ambiguity and external effect',
      depends_on: ['W02'],
      risk: 'high',
      estimated_files: 65,
      open_questions: ['Single-select or multi-select?'],
      external_effects: ['alter-shared-schema']
    }
  ]);

  try {
    // W01 -> tier1
    const d1 = startOrAdvanceActivePack(ctx);
    assert.equal(d1.action, 'IMPLEMENT');
    assert.equal(d1.tier, 'tier1');
    assert.equal(d1.instance, 'tier1-cli');
    recordCommitOutcome(ctx, { sha: '111111111111', files: 4, insertions: 40, deletions: 5 });

    // W02 -> cross_module auto tier2
    const d2 = startOrAdvanceActivePack(ctx);
    assert.equal(d2.action, 'IMPLEMENT');
    assert.equal(d2.tier, 'tier2');
    assert.equal(d2.instance, 'tier2-cli');
    recordCommitOutcome(ctx, { sha: '222222222222', files: 12, insertions: 120, deletions: 10 });

    // W03 -> pauses BLAST_RADIUS_SPLIT first
    const d3 = startOrAdvanceActivePack(ctx);
    assert.equal(d3.action, 'PAUSE_FOR_HUMAN');
    assert.equal(d3.gate.reason, ALLOWED_GATE_REASONS.BLAST_RADIUS_SPLIT);

    // Approve split -> next preflight gate is AMBIGUITY
    const r1 = resumeFromGate(ctx, { action: 'approve', decision: 'Proceed without split on tier2' });
    assert.equal(r1.outcome, 'paused_next_gate');
    assert.equal(r1.next.gate.reason, ALLOWED_GATE_REASONS.AMBIGUITY);

    // Approve ambiguity -> next preflight gate is EXTERNAL_EFFECT
    const r2 = resumeFromGate(ctx, { action: 'approve', decision: 'Use single-select' });
    assert.equal(r2.outcome, 'paused_next_gate');
    assert.equal(r2.next.gate.reason, ALLOWED_GATE_REASONS.EXTERNAL_EFFECT);

    // Approve external effect -> enters IMPLEMENT on tier2
    const r3 = resumeFromGate(ctx, { action: 'approve', decision: 'Schema change authorized' });
    assert.equal(r3.outcome, 'approved');
    assert.equal(r3.tier, 'tier2');
    assert.equal(r3.next.action, 'IMPLEMENT');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('2+2 repair ladder: tier1 fails 2 repairs -> auto-escalates to tier2 -> tier2 fails 2nd repair -> BUDGET_EXCEEDED', () => {
  const { repoDir, ctx } = setupCtx([
    { id: 'W01', title: 'Ladder test', risk: 'low', estimated_files: 5 }
  ]);

  try {
    const start = startOrAdvanceActivePack(ctx);
    assert.equal(start.tier, 'tier1');

    // Initial attempt -> verify fail -> tier1 repair #1
    recordImplementOutcome(ctx, { passed: true, sessionId: 'sess-t1-0' });
    const f1 = recordVerifyOutcome(ctx, { passed: false, summary: 'Compile error #1' });
    assert.equal(f1.outcome, 'repair_tier1');
    assert.equal(f1.attempt, 1);
    assert.equal(ctx.state.packs.W01.tier1_repairs, 1);

    // Tier1 repair #1 -> verify fail -> tier1 repair #2
    recordImplementOutcome(ctx, { passed: true, sessionId: 'sess-t1-1' });
    const f2 = recordVerifyOutcome(ctx, { passed: false, summary: 'Compile error #2' });
    assert.equal(f2.outcome, 'repair_tier1');
    assert.equal(f2.attempt, 2);
    assert.equal(ctx.state.packs.W01.tier1_repairs, 2);

    // Tier1 repair #2 -> verify fail -> AUTO ESCALATE TO TIER 2 (attempt 1)
    recordImplementOutcome(ctx, { passed: true, sessionId: 'sess-t1-2' });
    const f3 = recordVerifyOutcome(ctx, { passed: false, summary: 'Still failing on tier1' });
    assert.equal(f3.outcome, 'escalated_tier2');
    assert.equal(f3.tier, 'tier2');
    assert.equal(f3.instance, 'tier2-cli');
    assert.equal(f3.attempt, 1);
    assert.equal(ctx.state.packs.W01.escalated, true);
    assert.equal(ctx.state.packs.W01.last_session_id, null);

    // Tier2 attempt #1 -> verify fail -> tier2 repair #2
    recordImplementOutcome(ctx, { passed: true, sessionId: 'sess-t2-1' });
    const f4 = recordVerifyOutcome(ctx, { passed: false, summary: 'Tier2 attempt 1 failed' });
    assert.equal(f4.outcome, 'repair_tier2');
    assert.equal(f4.attempt, 2);

    // Tier2 attempt #2 -> verify fail -> PAUSED_FOR_HUMAN (BUDGET_EXCEEDED)
    recordImplementOutcome(ctx, { passed: true, sessionId: 'sess-t2-2' });
    const f5 = recordVerifyOutcome(ctx, { passed: false, summary: 'Tier2 attempt 2 failed' });
    assert.equal(f5.outcome, 'paused_budget_exceeded');
    assert.equal(ctx.state.packs.W01.status, 'PAUSED_FOR_HUMAN');
    assert.equal(ctx.state.packs.W01.gate.reason, ALLOWED_GATE_REASONS.BUDGET_EXCEEDED);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('infra failures (429/auth/timeout) NEVER consume repair budget; fallback only when explicitly enabled', () => {
  const { repoDir, ctx } = setupCtx([
    { id: 'W01', title: 'Infra immunity test', risk: 'low', estimated_files: 5 }
  ]);

  try {
    startOrAdvanceActivePack(ctx);
    const out = recordImplementOutcome(ctx, {
      passed: false,
      infraError: 'INFRA_QUOTA',
      summary: 'HTTP 429 rate limit exceeded'
    });
    assert.equal(out.outcome, 'paused_infra_blocked');
    assert.equal(out.question.kind, 'INFRA_BLOCKED');
    assert.equal(ctx.state.packs.W01.gate.reason, ALLOWED_GATE_REASONS.INFRA_BLOCKED);
    assert.equal(ctx.state.packs.W01.tier1_repairs, 0);
    assert.equal(ctx.state.packs.W01.tier2_repairs, 0);
    assert.equal(ctx.state.packs.W01.infra_failures, 1);

    // Explicit retry resumes IMPLEMENT without touching budgets
    const resumed = resumeFromGate(ctx, { action: 'retry', decision: 'Quota restored' });
    assert.equal(resumed.outcome, 'resumed_implement');
    assert.equal(ctx.state.packs.W01.tier1_repairs, 0);

    const { question } = runCli(['record', 'implement', '--infra-error', 'INFRA_AUTH'], repoDir);
    const alternate = question.options.find(({ label }) => label.includes('tier2-cli'));
    assert.ok(alternate.id.startsWith('switch_instance:'));
    const switched = runCli(['answer', '--question', question.id, '--option', alternate.id], repoDir);
    assert.equal(switched.outcome, 'switched_instance');
    assert.equal(switched.active_instance, 'tier2-cli');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }

  // Test explicit opt-in fallback
  const fb = setupCtx(
    [{ id: 'W01', title: 'Fallback test', risk: 'low', estimated_files: 5 }],
    { routing: { tier1: 'tier1-cli', tier2: 'tier2-cli', reviewer: 'reviewer-cli', on_infra_failure: 'fallback' } }
  );
  try {
    startOrAdvanceActivePack(fb.ctx);
    const out = recordImplementOutcome(fb.ctx, {
      passed: false,
      infraError: 'INFRA_QUOTA',
      summary: '429 quota hit'
    });
    assert.equal(out.outcome, 'infra_fallback');
    assert.equal(out.active_instance, 'tier1-backup');
    assert.equal(fb.ctx.state.packs.W01.tier1_repairs, 0);
  } finally {
    fs.rmSync(fb.repoDir, { recursive: true, force: true });
  }
});

test('executable globs rank directory and filename versions numerically and keep only files', () => {
  const dir = makeTempDir('grow-loop-executable-');
  try {
    const variants = ['26.1111.9664.0', '26.1120.6357.0', '9.0', '10.0'].map((version) => path.join(dir, `app_${version}`, 'x.exe'));
    for (const file of variants) {
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, 'fixture');
    }
    fs.mkdirSync(path.join(dir, 'app_99.0', 'x.exe'), { recursive: true });
    const pattern = path.join(dir, 'app_*', 'x.exe');
    assert.deepEqual(resolveExecutable(pattern), {
      path: variants[1], pattern, candidates: [variants[1], variants[0], variants[3], variants[2]]
    });

    const file9 = path.join(dir, 'app_10.0', 'runner_[v]9.0.exe');
    const file10 = path.join(dir, 'app_10.0', 'runner_[v]10.0.exe');
    fs.writeFileSync(file9, 'fixture');
    fs.writeFileSync(file10, 'fixture');
    const filenamePattern = 'app_10.0/runner_[v]*.exe';
    assert.deepEqual(resolveExecutable(filenamePattern, dir), {
      path: file10, pattern: filenamePattern, candidates: [file10, file9]
    });
    assert.equal(resolveExecutable('app_*/runner_[v]*.exe', dir).path, file10);
    assert.equal(resolveExecutable('literal.exe').path, 'literal.exe');

    // The second pattern attempts readdir on an existing file.
    for (const unmatched of [path.join(dir, 'app_*x.exe'), path.join(file9, 'app_*')]) {
      assert.deepEqual(resolveExecutable(unmatched), { path: null, pattern: unmatched, candidates: [] });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('all four external adapters stop before spawning when a configured executable is missing', async () => {
  const dir = makeTempDir('grow-loop-executable-missing-');
  try {
    for (const kind of ['claude', 'codex', 'dsh', 'custom-cmd']) {
      const adapter = getAdapter(kind);
      for (const executable of ['grow-loop-missing-cli', path.join(dir, 'x.exe'), path.join(dir, 'app_*', 'x.exe')]) {
        const cfg = { executable };
        const reason = path.basename(executable) === executable ? 'PATH 里没有这个命令' : '没有匹配的文件';
        const summary = `找不到执行程序：配置的是 ${executable}，${reason}。请检查安装或改 config.json 的 executable`;
        const probe = await adapter.probe(kind, cfg, { cwd: dir });
        assert.equal(probe.available, false);
        assert.equal(probe.error, summary);

        const runDir = fs.mkdtempSync(path.join(dir, `${kind}-`));
        const input = { instanceId: kind, cfg, repoDir: dir, runDir, taskFilePath: path.join(dir, 'absent-task.md'), stage: 'implement' };
        const preview = await adapter.dryRun(input);
        assert.deepEqual(preview.warnings, [summary]);
        const result = await adapter.run(input);
        assert.equal(result.status, 'infra_error');
        assert.equal(result.infra_error, 'INFRA_EXECUTABLE_NOT_FOUND');
        assert.equal(result.summary, summary);
        assert.equal(result.exit_code, null);
        assert.equal(result.executable_path, null);
        assert.equal(result.executor_version, null);
        assert.deepEqual(fs.readdirSync(runDir).sort(), ['dry-run.json', 'result.json']);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('all four external adapters use the latest glob match for probe, dry-run, and run', async () => {
  const dir = makeTempDir('grow-loop executable-available-');
  const originalPath = process.env.PATH;
  try {
    const windows = process.platform === 'win32';
    const name = windows ? 'claude.exe' : 'claude';
    const older = path.join(dir, 'app_9.0', name);
    const latest = path.join(dir, 'app_10.0', name);
    fs.mkdirSync(path.dirname(older));
    fs.mkdirSync(path.dirname(latest));
    fs.writeFileSync(older, 'must not be started');
    if (windows) fs.copyFileSync(process.execPath, latest);
    else fs.symlinkSync(process.execPath, latest);
    const executable = `app_*/${name}`;
    const mock = path.join(dir, 'executor.cjs');
    const task = path.join(dir, 'task.md');
    fs.writeFileSync(task, 'fixture task');
    fs.writeFileSync(mock, `
      const [first] = process.argv.slice(2);
      if (['--version', '--fixture-version'].includes(first)) {
        console.log('fixture 10.0');
      } else if (first === 'login') {
        console.log('Logged in');
      } else {
        const task = require('node:fs').readFileSync(0, 'utf8');
        console.log('ran: ' + task);
      }
    `);
    for (const kind of ['claude', 'codex', 'dsh', 'custom-cmd']) {
      const adapter = getAdapter(kind);
      const cfg = { executable, prefix_args: [mock], args: [mock] };
      if (kind === 'dsh' || kind === 'custom-cmd') cfg.probe_args = [mock, '--fixture-version'];
      const probe = await adapter.probe(kind, cfg, { cwd: dir });
      assert.equal(probe.available, true, probe.error);
      assert.equal(probe.cli_version, 'fixture 10.0');
      const runDir = path.join(dir, kind);
      const input = { instanceId: kind, cfg, repoDir: dir, runDir, taskFilePath: task, stage: 'implement' };
      assert.equal((await adapter.dryRun(input)).executable, latest);
      const result = await adapter.run(input);
      assert.equal(result.status, 'completed');
      assert.equal(result.executable_path, latest);
      assert.match(fs.readFileSync(path.join(runDir, 'stdout.log'), 'utf8'), /ran: fixture task/);
    }

    process.env.PATH = [path.dirname(latest), originalPath ?? ''].join(path.delimiter);
    const fromPath = await getAdapter('claude').probe('path-default', {}, { cwd: dir });
    assert.equal(fromPath.available, true, fromPath.error);
    assert.equal(fromPath.cli_version, process.version);
    const named = windows ? [name, 'claude'] : [name];
    for (const kind of ['claude', 'custom-cmd']) {
      for (const configured of named) {
        const byName = await getAdapter(kind).probe('named', { executable: configured }, { cwd: dir });
        assert.equal(byName.available, true, byName.error);
        assert.equal(getAdapter(kind).resolveCommand({ executable: configured }, dir).cmd, latest);
      }
    }
    for (const configured of ['', path.join(dir, 'gone', name), `gone_*/${name}`]) {
      const explicitMissing = await getAdapter('claude').probe('configured', { executable: configured }, { cwd: dir });
      assert.equal(explicitMissing.available, false);
      assert.match(explicitMissing.error, /找不到执行程序/);
    }
    if (windows) {
      assert.equal(getAdapter('claude').resolveCommand({ executable: path.join(path.dirname(latest), 'claude') }, dir).cmd, latest);
      assert.equal(getAdapter('claude').resolveCommand({ executable: 'app_*/claude' }, dir).cmd, null);
    }
    const shellProbe = await getAdapter('custom-cmd').probe('shell', { executable, shell: true }, { cwd: dir });
    assert.equal(shellProbe.available, true, shellProbe.error);
    assert.equal(shellProbe.cli_version, process.version);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('executable names use PATH and Windows paths prefer command extensions over npm shims', () => {
  const dir = makeTempDir('grow-loop executable-names-');
  const originalPath = process.env.PATH;
  try {
    const windows = process.platform === 'win32';
    const bin = path.join(dir, 'npm bin');
    fs.mkdirSync(bin);
    for (const name of ['codex', 'dsh']) {
      if (windows) {
        fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n');
        fs.writeFileSync(path.join(bin, `${name}.cmd`), '@echo off\r\n');
      } else {
        fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
      }
    }
    process.env.PATH = windows ? `"${bin}"` : bin;
    const expected = (name) => path.join(bin, windows ? `${name}.cmd` : name);

    for (const kind of ['codex', 'dsh']) {
      const adapter = getAdapter(kind);
      assert.equal(adapter.resolveCommand({}, dir).cmd, expected(kind));
      assert.equal(adapter.resolveCommand({ executable: kind }, dir).cmd, expected(kind));
      assert.equal(adapter.resolveCommand({ executable: path.join(bin, kind) }, dir).cmd, expected(kind));
    }
    if (windows) {
      assert.equal(getAdapter('codex').resolveCommand({ executable: 'CODEX.CMD' }, dir).cmd?.toLowerCase(), expected('codex').toLowerCase());
      const script = path.join(dir, 'agent.py');
      fs.writeFileSync(script, 'print(1)\n');
      assert.equal(getAdapter('custom-cmd').resolveCommand({ executable: script }, dir).cmd, script);
    }
    const unset = getAdapter('custom-cmd').resolveCommand({}, dir);
    assert.equal(unset.cmd, null);
    assert.match(unset.error, /（未配置）/);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a resolved Windows npm-style shim preserves its arguments when the path contains spaces',{ skip: process.platform !== 'win32' }, async () => {
  const dir = makeTempDir('grow-loop shim-');
  try {
    const shim = path.join(dir, 'app_10.0', 'fixture.cmd');
    const mock = path.join(dir, 'fixture.cjs');
    fs.mkdirSync(path.dirname(shim));
    fs.writeFileSync(mock, 'console.log(JSON.stringify(process.argv.slice(2)));');
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${mock}" %*\r\n`);
    const args = ['--inspect-version', 'argument with spaces', 'quote "inside"', 'trailing slash\\'];
    const cfg = { executable: 'app_*/fixture.cmd', probe_args: args, args, pass_stdin: false };
    const adapter = getAdapter('custom-cmd');
    const probe = await adapter.probe('shim', cfg, { cwd: dir });
    assert.equal(probe.available, true, probe.error);
    assert.deepEqual(JSON.parse(probe.cli_version), args);
    const runDir = path.join(dir, 'run');
    const result = await adapter.run({ instanceId: 'shim', cfg, repoDir: dir, runDir, stage: 'implement' });
    assert.equal(result.status, 'completed');
    assert.equal(result.executable_path, shim);
    assert.deepEqual(readJsonSafe(result.final_md), args);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing executable pauses implementation and review with a Chinese reason and no repair charge', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['app.mjs'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const executable = path.join(repoDir, 'missing_*', 'fixture.exe');
  const summary = `找不到执行程序：配置的是 ${executable}，没有匹配的文件。请检查安装或改 config.json 的 executable`;
  try {
    ctx.config.routing.on_infra_failure = 'fallback';
    ctx.config.executors['tier1-cli'] = { kind: 'codex', executable, fallback_instance: 'tier1-backup' };
    ctx.config.executors['reviewer-cli'] = { kind: 'claude', executable, model: 'fixture-review-model' };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');
    const probe = cli('probe').instances.find(({ instance_id }) => instance_id === 'tier1-cli');
    assert.equal(probe.available, false);
    assert.equal(probe.error, summary);
    assert.ok(cli('dispatch', '--dry-run').warnings.includes(summary));

    const implementation = cli('dispatch');
    assert.equal(implementation.result.infra_error, 'INFRA_EXECUTABLE_NOT_FOUND');
    assert.equal(implementation.transition.outcome, 'paused_infra_blocked');
    assert.equal(implementation.transition.gate.summary, summary);
    assert.equal(implementation.question.kind, 'INFRA_BLOCKED');
    assert.ok(implementation.question.body.includes(summary));
    const shell = cli('status', '--format', 'shell');
    assert.deepEqual(shell.question, implementation.question);
    assert.equal(shell.packs[0].instance, 'tier1-cli');
    assert.equal(shell.packs[0].tier1_repairs, 0);
    assert.equal(shell.packs[0].tier2_repairs, 0);
    const backup = shell.question.options.find(({ label }) => label.includes('tier1-backup'));
    cli('answer', '--question', shell.question.id, '--option', backup.id);
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');

    const review = cli('dispatch');
    assert.equal(review.result.stage, 'review');
    assert.equal(review.result.infra_error, 'INFRA_EXECUTABLE_NOT_FOUND');
    assert.equal(review.question.kind, 'INFRA_BLOCKED');
    assert.ok(review.question.body.includes(summary));
    assert.equal(cli('status', '--format', 'shell').packs[0].review_rounds, 0);
    assert.equal(cli('answer', '--question', review.question.id, '--option', 'retry').outcome, 'resumed_review');
    assert.equal(cli('next').reviewer_instance, 'reviewer-cli');
    const failures = readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'infra_failure');
    assert.deepEqual(failures.map(({ summary, repair_budget_consumed }) => [summary, repair_budget_consumed]), [[summary, false], [summary, false]]);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('live dispatch records executor versions, warns on change, and proceeds when a version probe times out', async () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['app.mjs'] }], { probe: { timeout_ms: 1200 } });
  const cli = (...args) => runCli(args, repoDir);
  const mock = path.join(repoDir, 'executor.cjs');
  const versionFile = path.join(repoDir, 'version.txt');
  const probeCalls = path.join(repoDir, 'probe-calls.txt');
  const executable = path.resolve(process.execPath);
  try {
    fs.writeFileSync(mock, `
      const fs = require('node:fs');
      if (process.argv[2] === '--fixture-version') {
        fs.appendFileSync(${JSON.stringify(probeCalls)}, 'probe\\n');
        const version = fs.readFileSync(${JSON.stringify(versionFile)}, 'utf8');
        if (version === 'hang') setTimeout(() => console.log('late version'), 3500);
        else console.log(version + '\\nignored second line');
      } else {
        process.stdin.resume();
        console.log('completed task');
      }
    `);
    ctx.config.executors['tier1-cli'] = {
      kind: 'custom-cmd', executable, args: [mock], probe_args: [mock, '--fixture-version'], model: 'fixture-model'
    };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');
    fs.writeFileSync(versionFile, 'fixture 1.0');
    const preview = cli('dispatch', '--dry-run');
    assert.equal(preview.dry_run.executable, executable);
    assert.equal(readJsonSafe(ctx.paths.statePath).executors_seen, undefined);
    assert.equal(fs.existsSync(probeCalls), false);

    function checkDispatch(run, expectedVersion) {
      assert.equal(run.transition.outcome, 'ready_for_verify');
      const result = readJsonSafe(path.join(run.run_dir, 'result.json'));
      assert.equal(result.executable_path, executable);
      assert.equal(result.executor_version, expectedVersion);
      const start = readEvents(ctx.paths.eventsPath).find(({ type, run_id }) => type === 'dispatch_started' && run_id === run.run_id);
      assert.equal(start.executable_path, executable);
      assert.equal(start.executor_version, expectedVersion);
      const { path: lastPath, version, at } = readJsonSafe(ctx.paths.statePath).executors_seen['tier1-cli'];
      assert.equal(lastPath, executable);
      assert.equal(version, expectedVersion);
      assert.ok(Number.isFinite(Date.parse(at)));
    }

    const first = cli('dispatch');
    checkDispatch(first, 'fixture 1.0');
    assert.equal(first.run_id, preview.run_id);
    assert.match(fs.readFileSync(cli('evidence').path, 'utf8'), /#### 执行程序换版本\r?\n\r?\n无/);
    fs.writeFileSync(versionFile, 'fixture 2.0');
    const second = cli('dispatch');
    checkDispatch(second, 'fixture 2.0');
    assert.ok(second.warnings.includes('tier1-cli 的程序换了：fixture 1.0 → fixture 2.0'));
    const changes = readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'executor_version_changed');
    assert.deepEqual(changes.map(({ run_id, old_path, new_path, old_version, new_version }) =>
      [run_id, old_path, new_path, old_version, new_version]), [[second.run_id, executable, executable, 'fixture 1.0', 'fixture 2.0']]);
    const evidence = fs.readFileSync(cli('evidence').path, 'utf8');
    assert.ok(evidence.includes('tier1-cli · custom-cmd / fixture-model · 版本 fixture 2.0'));
    assert.ok(evidence.includes(`| tier1-cli | ${executable} | ${executable} | fixture 1.0 | fixture 2.0 |`));

    fs.writeFileSync(versionFile, 'hang');
    checkDispatch(cli('dispatch'), null);
    assert.equal(fs.readFileSync(probeCalls, 'utf8'), 'probe\n'.repeat(3));
  } finally {
    // The timed-out child can hold its cwd on Windows. Use async removal so
    // cleanup can back off on EPERM while the process exits. Never rerun dispatch.
    await fs.promises.rm(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('infra classifier ignores model/tool text on clean exits and reads only CLI error events on failures', () => {
  const assistant429 = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Added retry when amap returns 429 rate limit' } });
  const tool401 = JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'expect(res.status).toBe(401)', exit_code: 1 } });
  const serverSource = "if (req.headers.origin !== allowedOrigin) throw new InputError('foreign origin', 403);";

  // Clean exit: whatever the executor read or wrote is not an infra failure
  assert.equal(classifyInfraError(0, `${assistant429}\n${tool401}`, '', false), null);
  assert.equal(classifyInfraError(0, serverSource, '', false), null);

  // Failed exit caused by code, while model text mentions 429/401: still a code failure
  assert.equal(classifyInfraError(1, `${assistant429}\n${tool401}`, '', false), null);

  // Failed exit with real CLI error events / stderr
  assert.equal(classifyInfraError(1, JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } }), '', false), 'INFRA_AUTH');
  assert.equal(classifyInfraError(1, JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: 429 Too Many Requests' }), '', false), 'INFRA_QUOTA');
  assert.equal(classifyInfraError(1, '', 'Error: 429 rate_limit_exceeded', false), 'INFRA_QUOTA');
  assert.equal(classifyInfraError(1, '', "'codex' is not recognized as an internal or external command", false), 'INFRA_CLI_CRASH');
  assert.equal(classifyInfraError(0, '', '', true), 'INFRA_TIMEOUT');

  // First line of a truncated tail is a JSON fragment and must not be scanned
  assert.equal(classifyInfraError(1, 'retry on 429 rate limit"}}\n', '', false), null);
});

test('grow-loop verify runs configured commands itself; self-reported passes need explicit opt-in', () => {
  const repoDir = makeTempDir('grow-loop-verify-');
  try {
    const manifestPath = path.join(repoDir, 'verify-manifest.json');
    writeJsonAtomic(manifestPath, {
      project: 'verify-demo',
      packs: [startablePack({ id: 'W01', title: 'Add a file checked by verification', acceptance_criteria: ['fixed.txt exists'] })]
    });
    runCli(['init', '--repo', repoDir, '--profile', 'standard-test', '--manifest', manifestPath, '--state-dir', '.loop']);
    const configPath = path.join(repoDir, '.loop', 'config.json');
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    fs.writeFileSync(path.join(repoDir, 'check.mjs'), "import fs from 'node:fs';\nif (!fs.existsSync('fixed.txt')) { console.error('assertion failed: fixed.txt missing'); process.exit(3); }\n", 'utf8');
    cfg.verification.commands = [`${shellQuote(process.execPath)} --version`, `${shellQuote(process.execPath)} check.mjs`];
    writeJsonAtomic(configPath, useFixtureReviewer(cfg));

    // Placeholders are not runnable commands
    assert.deepEqual(getVerificationCommands({ verification: { commands: ['# Replace me', '  '] } }), []);

    runCli(['next', '--repo', repoDir]);
    // Not in VERIFY yet -> refuse
    const early = runCliFailure(['verify', '--repo', repoDir]);
    assert.match(early.stderr, /not waiting for verification/);

    runCli(['record', 'implement', '--repo', repoDir, '--passed', '--summary', 'first try']);

    // A coordinator cannot assert a pass while commands are configured
    const selfPass = runCliFailure(['record', 'verify', '--repo', repoDir, '--passed', '--summary', 'trust me']);
    assert.match(selfPass.stderr, /run "grow-loop verify"/);

    // CLI-run verification fails on the real exit code and schedules a repair
    const v1 = runCli(['verify', '--repo', repoDir]);
    assert.equal(v1.passed, false);
    assert.equal(v1.git_watch.status, 'skipped');
    assert.equal(v1.commands.length, 2);
    assert.equal(v1.commands[1].exit_code, 3);
    assert.match(v1.summary, /退出码 3：assertion failed: fixed\.txt missing/);
    assert.equal(v1.transition.outcome, 'repair_tier1');
    assert.equal(v1.run_dirs.length, 2);
    let state = JSON.parse(fs.readFileSync(path.join(repoDir, '.loop', 'state.json'), 'utf8'));
    assert.equal(state.packs.W01.last_verify.source, 'cli');
    assert.equal(state.packs.W01.last_verify.passed, false);
    assert.equal(state.packs.W01.tier1_repairs, 1);
    assert.deepEqual(state.packs.W01.last_verify.failure.test_names, []);
    assert.match(state.packs.W01.last_verify.failure.excerpt, /fixed\.txt missing/);
    assert.ok(fs.existsSync(path.join(v1.run_dir, 'cmd-2', 'stderr.log')));
    // A failed verification records no lesson card.
    assert.equal(fs.existsSync(path.join(repoDir, 'loop-lessons')), false);

    // Repair, then the CLI observes a clean pass
    fs.writeFileSync(path.join(repoDir, 'fixed.txt'), 'ok\n', 'utf8');
    runCli(['record', 'implement', '--repo', repoDir, '--passed', '--summary', 'added fixed.txt']);
    const v2 = runCli(['verify', '--repo', repoDir]);
    assert.equal(v2.passed, true);
    assert.match(v2.summary, /^2\/2 条命令退出码都是 0/);
    assert.equal(v2.transition.outcome, 'ready_for_review');

    // Explicit opt-in still allows a manual pass, labelled as self-reported in evidence
    runCli([...reviewArgs('fail', [{ severity: 'HIGH', title: 'Missing edge case' }], 'fixture-reviewer'), '--repo', repoDir]);
    runCli(['record', 'implement', '--repo', repoDir, '--passed', '--summary', 'edge case']);
    const manual = runCli(['record', 'verify', '--repo', repoDir, '--passed', '--allow-self-report', '--summary', 'checked by hand']);
    assert.equal(manual.outcome, 'ready_for_review');
    state = JSON.parse(fs.readFileSync(path.join(repoDir, '.loop', 'state.json'), 'utf8'));
    assert.equal(state.packs.W01.last_verify.source, 'self_reported');

    const ev = runCli(['evidence', '--repo', repoDir]);
    const md = fs.readFileSync(ev.path, 'utf8');
    assert.match(md, /\| CLI 实跑 \|/);
    assert.match(md, /\| 自报 \|/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('verification reruns the whole command sequence once and records a flaky pass without a repair or lesson', () => {
  const node = shellQuote(process.execPath);
  const { repoDir, ctx } = setupCtx([{ id: 'W' }], {
    verification: { commands: [`${node} count.mjs`, `${node} flaky.mjs`, `${node} --version`] }
  });
  try {
    fs.writeFileSync(path.join(repoDir, 'count.mjs'), "import fs from 'node:fs'; fs.appendFileSync('attempts.txt', '1');");
    fs.writeFileSync(path.join(repoDir, 'flaky.mjs'), `
import fs from 'node:fs';
if (fs.readFileSync('attempts.txt', 'utf8') === '1') {
  console.error('temporary failure');
  process.exitCode = 7;
}
`);
    runCli(['next'], repoDir);
    runCli(['record', 'implement', '--passed'], repoDir);
    const verify = runCli(['verify'], repoDir);
    assert.equal(verify.transition.outcome, 'ready_for_review');
    assert.equal(verify.passed, true);
    assert.equal(verify.flaky, true);
    const [first, second] = verify.run_dirs;
    assert.notEqual(first, second);
    assert.deepEqual(readJsonSafe(path.join(first, 'verify-result.json')).commands.map((c) => c.exit_code), [0, 7]);
    assert.deepEqual(readJsonSafe(path.join(second, 'verify-result.json')).commands.map((c) => c.exit_code), [0, 0, 0]);
    assert.equal(fs.existsSync(path.join(first, 'cmd-3')), false);
    assert.match(fs.readFileSync(path.join(first, 'cmd-2', 'stderr.log'), 'utf8'), /temporary failure/);
    assert.ok(fs.existsSync(path.join(second, 'cmd-2', 'stderr.log')));
    const pack = readJsonSafe(ctx.paths.statePath).packs.W;
    assert.equal(pack.status, 'REVIEW');
    assert.deepEqual([pack.tier1_repairs, pack.tier2_repairs], [0, 0]);
    assert.equal(pack.last_verify.passed, true);
    assert.equal(pack.last_verify.flaky, true);
    assert.deepEqual(pack.last_verify.run_dirs, verify.run_dirs);
    assert.equal(fs.existsSync(path.join(ctx.state.repo_dir, 'loop-lessons')), false);
    const events = readEvents(ctx.paths.eventsPath).filter((event) => event.type === 'verify_recorded');
    assert.equal(events.length, 1);
    assert.equal(events[0].flaky, true);
    assert.deepEqual(events[0].run_dirs, verify.run_dirs);
    assert.equal(events[0].attempt_seconds.length, 2);
    assert.ok(events[0].attempt_seconds.every(n => n >= 0));
    assert.match(runCliText(['report'], repoDir), /已记录耗时：验证 [\d.]+s/);
    const timings = fs.readFileSync(runCli(['evidence'], repoDir).path, 'utf8');
    const [initial, retry] = events[0].attempt_seconds;
    assert.ok(timings.includes(`| W | — | — | ${(initial + retry).toFixed(2)} | ${retry.toFixed(2)} |`));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

function setupBaselineVerification({ commands, verifyCommands, retryOnce = false } = {}) {
  const command = `${shellQuote(process.execPath)} full-suite.mjs`;
  const { repoDir, ctx } = setupCtx([{ id: 'W', verify_commands: verifyCommands }], {
    verification: {
      commands, retry_once: retryOnce,
      baseline: { command, failure_pattern: '^(?:FAILED|ERROR) (\\S+)' }
    },
    review: { mode: 'none' }
  });
  fs.writeFileSync(path.join(repoDir, 'full-suite.mjs'), `
import fs from 'node:fs';
const file = 'full-suite.json';
const runs = JSON.parse(fs.readFileSync(file, 'utf8'));
const { stdout = '', stderr = '', code = 0, encoding = 'utf8' } = runs[0];
if (runs.length > 1) fs.writeFileSync(file, JSON.stringify(runs.slice(1)));
process.stdout.write(stdout, encoding);
process.stderr.write(stderr, encoding);
process.exitCode = code;
`);
  const setSuite = (...runs) => writeJsonAtomic(path.join(repoDir, 'full-suite.json'), runs);
  return { repoDir, ctx, command, setSuite };
}

test('baseline records decoded failures, reports regressions in repair tasks, and only shrinks at commit', () => {
  const { repoDir, ctx, command, setSuite } = setupBaselineVerification();
  const { baselinePath, eventsPath, statePath } = ctx.paths;
  try {
    ctx.config.verification.output_encoding = 'utf-16le';
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    const old = {
      stdout: 'FAILED old::z\nFAILED old::a\n',
      stderr: 'ERROR old::修复\nFAILED old::a\n',
      encoding: 'utf16le', code: 1
    };
    setSuite(old);
    const recorded = runCli(['verify', '--record-baseline'], repoDir);
    assert.equal(recorded.command, command);
    assert.equal(recorded.exit_code, 1);
    assert.equal(recorded.head, null);
    assert.ok(Number.isFinite(Date.parse(recorded.recorded_at)));
    assert.deepEqual(recorded.failures, ['old::a', 'old::z', 'old::修复']);
    assert.deepEqual(readJsonSafe(baselinePath), recorded);
    const [event] = readEvents(eventsPath);
    assert.deepEqual(event, { ts: event.ts, type: 'baseline_recorded', ...recorded });
    assert.equal(readJsonSafe(statePath).packs.W.status, 'PENDING');

    runCli(['next'], repoDir);
    const initial = runCli(['dispatch', '--dry-run'], repoDir);
    const initialTask = fs.readFileSync(path.join(initial.run_dir, 'task.md'), 'utf8');
    assert.match(initialTask, /## 全量测试\n\n/);
    assert.ok(initialTask.includes(command));
    assert.match(initialTask, /本来就失败的有 3 条/);
    assert.ok(initialTask.includes(baselinePath.replace(/\\/g, '/')));
    assert.match(initialTask, /只有名单外的新失败算本包的。全量命令由 Loop 交回后统一执行/);
    runCli(['record', 'implement', '--passed'], repoDir);
    assert.match(runCliFailure(['record', 'verify', '--passed'], repoDir).stderr, /run "grow-loop verify"/);
    const existing = runCli(['verify'], repoDir);
    assert.equal(existing.passed, true);
    assert.deepEqual(existing.commands.map(({ source, exit_code }) => [source, exit_code]), [['baseline', 1]]);
    assert.deepEqual(existing.baseline, { failures: recorded.failures, fixed: [] });

    runCli(['record', 'implement', '--passed'], repoDir);
    setSuite({ ...old, stderr: old.stderr + 'FAILED new::case\n' });
    const regressed = runCli(['verify'], repoDir);
    assert.equal(regressed.passed, false);
    assert.equal(regressed.summary, '全量测试新增 1 条失败');
    assert.deepEqual(regressed.failure.test_names, ['new::case']);
    const repair = runCli(['dispatch', '--dry-run'], repoDir);
    const repairTask = fs.readFileSync(path.join(repair.run_dir, 'task.md'), 'utf8');
    assert.match(repairTask, /### Failed Tests\n- new::case\n\n/);
    assert.match(repairTask, /## 全量测试\n\n/);
    assert.match(repairTask, /本来就失败的有 3 条/);

    runCli(['record', 'implement', '--passed'], repoDir);
    setSuite({ ...old, stderr: '' });
    const fixed = runCli(['verify'], repoDir);
    assert.equal(fixed.passed, true);
    assert.deepEqual(fixed.baseline, { failures: ['old::a', 'old::z'], fixed: ['old::修复'] });
    assert.deepEqual(readJsonSafe(statePath).packs.W.last_verify.baseline, fixed.baseline);
    assert.deepEqual(readJsonSafe(baselinePath), recorded);

    // Simulate another package removing old::z before this package records its commit.
    writeJsonAtomic(baselinePath, { ...recorded, failures: ['old::a', 'old::修复'] });
    const commit = runCli(['record', 'commit', '--sha', '111111111111'], repoDir);
    assert.equal(commit.outcome, 'committed');
    assert.deepEqual(readJsonSafe(baselinePath), { ...recorded, failures: ['old::a'] });
    const updates = readEvents(eventsPath).filter(({ type }) => type === 'baseline_updated');
    assert.equal(updates.length, 1);
    assert.equal(updates[0].pack_id, 'W');
    assert.deepEqual(updates[0].removed, ['old::修复']);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('baseline setup errors and crashed commands never approve or replace a baseline', () => {
  const { repoDir, ctx, setSuite } = setupBaselineVerification();
  const { baselinePath, configPath, eventsPath } = ctx.paths;
  try {
    const baseline = ctx.config.verification.baseline;
    delete ctx.config.verification.baseline;
    writeJsonAtomic(configPath, ctx.config);
    assert.match(runCliFailure(['verify', '--record-baseline'], repoDir).stderr, /config.json.*verification\.baseline\.command/);
    assert.match(runCliFailure(['verify', '--record-baseline', '--mark-env', 'example'], repoDir).stderr, /--record-baseline 和 --mark-env 不能一起用/);

    for (const failure_pattern of ['^(?:FAILED|ERROR) \\S+', '^(FAILED) (\\S+)', '(']) {
      ctx.config.verification.baseline = { ...baseline, failure_pattern };
      writeJsonAtomic(configPath, ctx.config);
      assert.match(runCliFailure(['verify', '--record-baseline'], repoDir).stderr, /verification\.baseline\.failure_pattern/);
    }
    ctx.config.verification.baseline = baseline;
    writeJsonAtomic(configPath, ctx.config);
    setSuite({ stderr: 'runner stopped before collecting tests\n', code: 2 });
    assert.match(runCliFailure(['verify', '--record-baseline'], repoDir).stderr, /全量测试跑挂了[^\n]*\nrunner stopped/);
    assert.equal(fs.existsSync(baselinePath), false);

    runCli(['next'], repoDir);
    runCli(['record', 'implement', '--passed'], repoDir);
    assert.match(runCliFailure(['verify'], repoDir).stderr, /缺少 baseline\.json.*--record-baseline/);
    setSuite({ stdout: 'FAILED old::case\n', code: 1 });
    const recorded = runCli(['verify', '--record-baseline'], repoDir);
    setSuite({ stderr: 'runner stopped before collecting tests\n', code: 2 });
    const crashed = runCli(['verify'], repoDir);
    assert.equal(crashed.passed, false);
    assert.match(crashed.summary, /全量测试跑挂了/);
    assert.match(crashed.failure.excerpt, /runner stopped/);
    assert.deepEqual(crashed.failure.test_names, []);
    assert.deepEqual(crashed.baseline.fixed, []);
    assert.match(runCliFailure(['verify', '--record-baseline'], repoDir).stderr, /全量测试跑挂了/);
    assert.deepEqual(readJsonSafe(baselinePath), recorded);
    assert.equal(readEvents(eventsPath).filter(({ type }) => type === 'baseline_recorded').length, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('baseline retries all checks after new failures and records a flaky pass', () => {
  const node = shellQuote(process.execPath);
  const { repoDir, ctx, setSuite } = setupBaselineVerification({
    commands: [`${node} --version`], verifyCommands: [`${node} --version`], retryOnce: true
  });
  try {
    setSuite({ stdout: 'all tests passed\n' });
    assert.deepEqual(runCli(['verify', '--record-baseline'], repoDir).failures, []);
    runCli(['next'], repoDir);
    runCli(['record', 'implement', '--passed'], repoDir);
    setSuite({ stdout: 'FAILED new::flaky\n', code: 1 }, { stdout: 'all tests passed\n' });
    const verified = runCli(['verify'], repoDir);
    assert.equal(verified.passed, true);
    assert.equal(verified.flaky, true);
    assert.equal(verified.run_dirs.length, 2);
    const [first, second] = verified.run_dirs.map((dir) => readJsonSafe(path.join(dir, 'verify-result.json')));
    assert.deepEqual(first.commands.map(({ source, exit_code }) => [source, exit_code]), [
      ['global', 0], ['pack', 0], ['baseline', 1]
    ]);
    assert.deepEqual(first.failure.test_names, ['new::flaky']);
    assert.deepEqual(second.commands.map(({ source, exit_code }) => [source, exit_code]), [
      ['global', 0], ['pack', 0], ['baseline', 0]
    ]);
    const pack = readJsonSafe(ctx.paths.statePath).packs.W;
    assert.equal(pack.tier1_repairs, 0);
    assert.equal(pack.last_verify.flaky, true);
    const events = readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'verify_recorded');
    assert.equal(events.length, 1);
    assert.equal(events[0].flaky, true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('mark-env undoes escalation or the budget gate, keeps lesson cards, and closes at dispatch', () => {
  for (const exhausted of [false, true]) {
    const { repoDir, stateDir, ctx } = setupCtx([{ id: 'W' }], {
      verification: { commands: [`${shellQuote(process.execPath)} broken.mjs`], retry_once: false },
      budgets: { tier1_max_repairs: 0, tier2_max_repairs: exhausted ? 0 : 2 }
    });
    try {
      fs.writeFileSync(path.join(repoDir, 'broken.mjs'), `
import fs from 'node:fs';
if (!fs.existsSync('service-ready')) {
  console.error('local service unavailable');
  process.exitCode = 4;
}
`);
      const earlier = addProjectCard(ctx, { title: 'Earlier lesson', do: 'Keep this card', files: ['src/**'], source: 'fixture' });
      runCli(['next'], repoDir);
      runCli(['record', 'implement', '--passed', '--session-id', 'original-session'], repoDir);
      const failure = runCli(['verify'], repoDir);
      assert.equal(failure.transition.outcome, exhausted ? 'paused_budget_exceeded' : 'escalated_tier2');
      if (exhausted) {
        assert.deepEqual(failure.question, failure.transition.question);
        assert.deepEqual(failure.question.options.map(({ id }) => id), failure.transition.gate.allowed_resume_actions);
      }
      assert.equal(failure.run_dirs.length, 1);
      const failedPack = readJsonSafe(ctx.paths.statePath).packs.W;
      assert.equal(failedPack.current_tier, exhausted ? 'tier1' : 'tier2');
      assert.equal(failedPack.last_session_id, exhausted ? 'original-session' : null);
      assert.match(runCliFailure(['verify', '--mark-env'], repoDir).stderr, /non-empty reason/);
      assert.match(runCliFailure(['verify', '--mark-env', '   '], repoDir).stderr, /non-empty reason/);

      const reason = '本机测试服务未启动';
      if (exhausted) fs.writeFileSync(path.join(repoDir, 'service-ready'), '');
      const rerun = runCli(['verify', '--mark-env', reason], repoDir);
      assert.equal(rerun.passed, exhausted);
      assert.equal(rerun.transition.outcome, exhausted ? 'ready_for_review' : 'verify_environment_failed');
      assert.notEqual(rerun.run_dir, failure.run_dir);
      const pack = readJsonSafe(ctx.paths.statePath).packs.W;
      assert.equal(pack.status, exhausted ? 'REVIEW' : 'VERIFY');
      assert.equal(pack.current_tier, 'tier1');
      assert.equal(pack.active_instance, 'tier1-cli');
      assert.equal(pack.last_session_id, 'original-session');
      assert.equal(pack.escalated, false);
      assert.equal(pack.escalation_reason, null);
      assert.equal(pack.gate, null);
      assert.deepEqual([pack.tier1_repairs, pack.tier2_repairs], [0, 0]);
      assert.equal(pack.repair_rounds, 0);
      assert.equal(pack.last_verify.environment_reason, reason);
      assert.equal(pack.last_verify.repair_undo, undefined);
      assert.deepEqual(runCli(['lesson', 'list'], repoDir).project.map(({ id }) => id), [earlier.id]);
      assert.equal(fs.readdirSync(path.join(repoDir, 'loop-lessons')).length, 1);
      const marked = readEvents(ctx.paths.eventsPath).find((event) => event.type === 'verify_marked_environment');
      assert.equal(marked.reason, reason);
      assert.deepEqual(marked.run_dirs, failure.run_dirs);
      assert.equal('removed_lesson_id' in marked, false);

      if (!exhausted) {
        assert.match(runCliFailure(['verify', '--mark-env', reason], repoDir).stderr, /no verification failure eligible/);
        runCli(['verify'], repoDir);
        runCli(['pack', 'tier', '--id', 'W', '--tier', 'tier2', '--reason', 'Keep the specialist executor'], repoDir);
        runCli(['verify', '--mark-env', reason], repoDir);
        const manuallyRouted = readJsonSafe(ctx.paths.statePath).packs.W;
        assert.equal(manuallyRouted.current_tier, 'tier2');
        assert.equal(manuallyRouted.active_instance, 'tier2-cli');
        assert.equal(manuallyRouted.tier2_repairs, 0);
        assert.match(manuallyRouted.escalation_reason, /Keep the specialist executor/);
        runCli(['verify'], repoDir);
        runCli(['dispatch', '--dry-run'], repoDir);
        assert.ok(readJsonSafe(ctx.paths.statePath).packs.W.last_verify.repair_undo);
        const dispatched = runCli(['dispatch'], repoDir);
        assert.equal(dispatched.result.status, 'host_action_required');
        assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.last_verify.repair_undo, undefined);
        assert.match(runCliFailure(['verify', '--mark-env', reason], repoDir).stderr, /no verification failure eligible/);
      }
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  }
});

test('verification supplies environment overrides and prepends PATH while decoding split UTF-8 and GBK output', () => {
  const windows = process.platform === 'win32';
  const command = `${shellQuote(process.execPath)} print.mjs`;
  const { repoDir, ctx } = setupCtx([{ id: 'W' }], { verification: { commands: [command] } });
  try {
    const prefixes = ['first tool dir', 'second tool dir'].map((dir) => path.join(repoDir, dir));
    Object.assign(ctx.config.verification, {
      env: {
        W4_TEST_VALUE: 'configured',
        ...(windows && { pAtH: path.join(repoDir, 'configured-path'), pythonutf8: '0' })
      },
      path_prepend: prefixes
    });
    fs.writeFileSync(path.join(repoDir, 'print.mjs'), `
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const pathKeys = Object.keys(process.env).filter((key) => key.toUpperCase() === 'PATH');
console.log(JSON.stringify({
  value: process.env.W4_TEST_VALUE,
  path: process.env.PATH.split(path.delimiter),
  pathKeyCount: pathKeys.length,
  pythonUtf8: process.env.PYTHONUTF8,
  pythonIOEncoding: process.env.PYTHONIOENCODING
}));
const bytes = process.env.W4_TEST_ENCODING === 'gbk' ? Buffer.from('d6d0cec4d1e9d6a4', 'hex') : Buffer.from('中文验证');
process.stdout.write(bytes.subarray(0, 1));
await delay(40);
process.stdout.write(bytes.subarray(1));
process.stderr.write(bytes.subarray(0, 1));
await delay(40);
process.stderr.write(bytes.subarray(1));
`);
    runCli(['next'], repoDir);
    for (const encoding of [undefined, 'gbk']) {
      ctx.config.verification.output_encoding = encoding;
      ctx.config.verification.env.W4_TEST_ENCODING = encoding ?? 'utf-8';
      writeJsonAtomic(ctx.paths.configPath, ctx.config);
      runCli(['record', 'implement', '--passed'], repoDir);
      const next = runCli(['next'], repoDir);
      assert.deepEqual(next.verification.commands, [command]);
      assert.equal(next.verification.env, undefined);
      assert.equal(next.verification.path_prepend, undefined);
      const result = runCli(['verify'], repoDir);
      assert.equal(result.passed, true, result.summary);
      const [metadata, output] = fs.readFileSync(result.commands[0].stdout_log, 'utf8').split(/\r?\n/);
      const env = JSON.parse(metadata);
      assert.equal(env.value, 'configured');
      assert.deepEqual(env.path.slice(0, 2), prefixes);
      if (windows) {
        assert.equal(env.pathKeyCount, 1);
        assert.equal(env.path[2], ctx.config.verification.env.pAtH);
        assert.equal(env.pythonIOEncoding, 'utf-8');
        assert.equal(env.pythonUtf8, '0');
      }
      assert.equal(output, '中文验证');
      assert.equal(fs.readFileSync(result.commands[0].stderr_log, 'utf8'), '中文验证');
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('pack verification follows global checks, gates self-reports, and supplies repair diagnostics', () => {
  const node = shellQuote(process.execPath);
  const globalCommand = `${node} global.mjs`;
  const packCommand = `${node} pack.mjs`;
  const { repoDir, ctx } = setupCtx([{ id: 'W' }, { id: 'PACK', verify_commands: [packCommand] }], {
    verification: { commands: [globalCommand], retry_once: false }
  });
  try {
    fs.writeFileSync(path.join(repoDir, 'global.mjs'), "import fs from 'node:fs'; fs.writeFileSync('global-ran', 'ok'); console.log('global ran');");
    fs.writeFileSync(path.join(repoDir, 'pack.mjs'), `
import fs from 'node:fs';
if (!fs.existsSync('global-ran')) throw new Error('Global check should run first');
console.log('not ok 1 - tap checkout');
console.log('  AssertionError: cart count mismatch');
console.log('✖ spec checkout (2ms)');
console.log('FAILED tests/test_refund.py::test_refund - AssertionError: refund rejected');
console.error('E   assert total == 0');
console.error('[ERROR] Tests run: 1, Failures: 1, Errors: 0, Skipped: 0 -- in CheckoutTest');
console.error('[ERROR] CheckoutTest.refund:42 expected: <0> but was: <1>');
for (let i = 0; i < 100; i++) console.log('verbose output line ' + i + ': ' + 'x'.repeat(90));
process.exitCode = 5;
`);
    runCli(['next'], repoDir);
    runCli(['record', 'implement', '--pack', 'W', '--passed'], repoDir);
    const global = runCli(['verify', '--pack', 'W'], repoDir);
    assert.equal(global.passed, true);
    assert.deepEqual(global.commands.map((c) => [c.command, c.source]), [[globalCommand, 'global']]);
    fs.unlinkSync(path.join(repoDir, 'global-ran'));

    const initial = runCli(['dispatch', '--pack', 'PACK', '--dry-run'], repoDir);
    const initialTask = fs.readFileSync(path.join(initial.run_dir, 'task.md'), 'utf8');
    assert.ok(initialTask.includes('`' + globalCommand + '` (global)'));
    assert.ok(initialTask.includes('`' + packCommand + '` (pack)'));
    runCli(['record', 'implement', '--pack', 'PACK', '--passed'], repoDir);
    const combined = runCli(['verify', '--pack', 'PACK'], repoDir);
    assert.deepEqual(combined.commands.map((c) => [c.command, c.source, c.exit_code]), [
      [globalCommand, 'global', 0], [packCommand, 'pack', 5]
    ]);
    const [globalResult, packResult] = combined.commands;
    assert.match(fs.readFileSync(globalResult.stdout_log, 'utf8'), /global ran/);
    assert.notEqual(path.dirname(globalResult.stdout_log), path.dirname(packResult.stdout_log));
    const failure = readJsonSafe(ctx.paths.statePath).packs.PACK.last_verify.failure;
    assert.deepEqual(failure.test_names, [
      'tap checkout', 'spec checkout', 'tests/test_refund.py::test_refund', 'CheckoutTest', 'CheckoutTest.refund'
    ]);
    assert.match(failure.excerpt, /verbose output line 99/);
    assert.doesNotMatch(failure.excerpt, /tap checkout/);
    assert.ok(failure.excerpt.length <= 6000);
    for (const line of [
      'AssertionError: cart count mismatch',
      'E   assert total == 0',
      '[ERROR] CheckoutTest.refund:42 expected: <0> but was: <1>'
    ]) {
      assert.ok(failure.assertion_lines.includes(line), line);
    }
    const repair = runCli(['dispatch', '--pack', 'PACK', '--dry-run'], repoDir);
    const task = fs.readFileSync(path.join(repair.run_dir, 'task.md'), 'utf8');
    assert.match(task, /## Last Machine Verification Failure/);
    assert.match(task, /Exit code: 5/);
    assert.match(task, /Timed out: no/);
    for (const detail of [
      ...failure.test_names, ...failure.assertion_lines, packResult.stdout_log, packResult.stderr_log,
      '`' + globalCommand + '` (global)', '`' + packCommand + '` (pack)'
    ]) {
      assert.ok(task.includes(detail), detail);
    }

    ctx.config.verification.commands = ['# disabled', ''];
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    runCli(['record', 'implement', '--pack', 'PACK', '--passed'], repoDir);
    assert.match(runCliFailure(['record', 'verify', '--pack', 'PACK', '--passed'], repoDir).stderr, /run "grow-loop verify"/);
    const packageOnly = runCli(['verify', '--pack', 'PACK'], repoDir);
    assert.deepEqual(packageOnly.commands.map((c) => [c.command, c.source]), [[packCommand, 'pack']]);
    runCli(['record', 'implement', '--pack', 'W', '--passed'], repoDir);
    assert.match(runCliFailure(['verify', '--pack', 'W'], repoDir).stderr, /No runnable verification\.commands.*or verify_commands/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

// Fixture packages have one criterion, AC1, which the reviewer passes unless a test says otherwise.
function reviewMarkdown(verdict, findings, acceptance = [{ id: 'AC1', result: 'pass', evidence: 'fixture' }], prior) {
  return `VERDICT: ${verdict.toUpperCase()}\n\n\`\`\`json\n${JSON.stringify({ verdict, summary: 'Review complete', findings, acceptance, ...(prior && { prior }) }, null, 2)}\n\`\`\`\n`;
}

test('review reports validate the conclusion, JSON fence and findings with locations', () => {
  const pass = reviewMarkdown('pass', [{ severity: 'lOw', title: 'Clarify retry log', locator: 'src/retry.mjs' }]);
  const bold = pass.replace('VERDICT: PASS', '  **VERDICT: PASS**  ').replaceAll('\n', '\r\n');
  assert.deepEqual(parseReviewReport(bold), {
    verdict: 'PASS', summary: 'Review complete', findings: [{ severity: 'LOW', title: 'Clarify retry log', locator: 'src/retry.mjs' }],
    acceptance: [{ id: 'AC1', result: 'pass', evidence: 'fixture' }]
  });

  const cases = [
    [pass.replace('VERDICT: PASS', 'Review complete'), /VERDICT line/],
    ['VERDICT: PASS\n```text\n```', /JSON block.*one fenced/],
    [`${pass}\n\`\`\`json\n{}\n\`\`\``, /Line \d+, JSON block.*only one/],
    [pass.replace(/```\n$/, ''), /Line 3, JSON block.*closing fence/],
    ['VERDICT: PASS\n```json\n{\n  "findings": [1,]\n}\n```', /Line 4, column 18, JSON block.*syntax/],
    ['VERDICT: PASS\n```json\n{\n  "findings": [],\n}\n```', /Line 5, column 1, JSON block.*syntax/],
    [pass.replace('VERDICT: PASS', 'VERDICT: FAIL'), /verdict.*disagrees with VERDICT on line 1/],
    [reviewMarkdown('pass', {}), /findings.*array/],
    ...[undefined, 'CRITICAL', 'P1', 'Medium-High'].map((severity) => [
      reviewMarkdown('pass', [{ severity: 'LOW', title: 'Valid' }, { severity, title: 'Check severity' }]), /finding 2, severity/
    ]),
    [reviewMarkdown('pass', [{ severity: 'LOW' }]), /finding 1, title/],
    [reviewMarkdown('fail', [{ severity: 'LOW', title: 'Only a low' }]), /findings.*FAIL requires/],
    [reviewMarkdown('fail', []), /findings.*FAIL requires/],
    [reviewMarkdown('pass', [{ severity: 'HIGH', title: 'Blocking' }]), /finding 1, severity.*PASS cannot include/]
  ];
  for (const [markdown, diagnostic] of cases) {
    const result = parseReviewReport(markdown);
    assert.match(result.errors?.join('\n') || '', diagnostic);
  }
});

test('dispatch records valid reviews, rejects invalid reports and self-reviews, and settles in-round tech debt', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W5', scope_files: ['src/retry.mjs'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const mock = path.join(repoDir, 'mock-review.cjs');
  const report = path.join(repoDir, 'review.md');
  const legacy = '# Prior tech debt\r\n\r\n- Preserve this entry exactly.\r\n';
  const findings = [
    { severity: 'HIGH', title: 'Retry skips verification', locator: 'src/retry.mjs#verify', rule: 'Verify after each retry' },
    { severity: 'low', title: 'Clarify retry log', detail: 'Include the attempt number' },
    { severity: 'MEDIUM', title: 'Forward elapsed time' }
  ];
  const readPack = () => readJsonSafe(ctx.paths.statePath).packs.W5;
  try {
    fs.writeFileSync(ctx.paths.techDebtMdPath, legacy);
    fs.writeFileSync(mock, `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('fixture-codex 1.0'); process.exit(0); }
      process.stdin.resume();
      if (args[args.indexOf('--sandbox') + 1] !== 'read-only') throw new Error('Reviewer must be read-only');
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'review-thread' }));
      fs.copyFileSync(${JSON.stringify(report)}, args[args.indexOf('--output-last-message') + 1]);
      process.exitCode = args.includes('--mock-fail') ? 2 : 0;
    `);
    const reviewer = { kind: 'codex', executable: process.execPath, prefix_args: [mock], model: 'review-model',
      reasoning_effort_by_stage: { review: 'high', recheck: 'medium' } };
    ctx.config.executors['reviewer-cli'] = reviewer;
    ctx.config.executors.self.model = 'host-review-model';
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    const awaitingReview = readPack();
    assert.equal(awaitingReview.status, 'REVIEW');

    const valid = reviewMarkdown('fail', findings);
    for (const [markdown, expected] of [
      [valid.replace('VERDICT: FAIL', 'Review complete'), /VERDICT line/],
      [valid.replace('"low"', '"CRITICAL"'), /finding 2, severity/]
    ]) {
      fs.writeFileSync(report, markdown);
      const rejected = fail('dispatch', '--stage', 'review');
      assert.equal(rejected.status, 1);
      const { result, transition } = JSON.parse(rejected.stdout);
      assert.equal(result.status, 'completed');
      assert.equal(result.read_only, true);
      assert.equal(transition.outcome, 'review_report_invalid');
      assert.equal(transition.report_path, result.final_md);
      assert.match(transition.errors.join('\n'), expected);
      assert.deepEqual(readPack(), awaitingReview);
    }
    assert.equal(fail('record', 'review', '--report', path.join(repoDir, 'missing.md')).status, 1);
    assert.deepEqual(readPack(), awaitingReview);
    const rejectedEvents = readEvents(ctx.paths.eventsPath);
    assert.equal(rejectedEvents.filter(({ type }) => type === 'review_report_invalid').length, 3);
    assert.equal(rejectedEvents.filter(({ type }) => type === 'review_recorded').length, 0);
    assert.equal(fs.existsSync(ctx.paths.techDebtJsonPath), false);

    fs.writeFileSync(report, valid);
    reviewer.prefix_args = [mock, '--mock-fail'];
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    const failedRun = cli('dispatch', '--stage', 'review');
    assert.equal(failedRun.result.status, 'failed');
    assert.equal(failedRun.transition, null);
    assert.deepEqual(readPack(), awaitingReview);
    reviewer.prefix_args = [mock];
    writeJsonAtomic(ctx.paths.configPath, ctx.config);

    const run = cli('dispatch', '--stage', 'review');
    assert.equal(run.transition.outcome, 'repair_tier1');
    assert.equal(readPack().review_session.id, 'review-thread');
    assert.equal(readPack().last_session_id, null);
    assert.match(fail('dispatch', '--dry-run', '--resume', 'review-thread').stderr, /另一工作包、角色/);
    assert.equal(readPack().status, 'IMPLEMENT');
    // The finding carries the card written for its rule.
    assert.deepEqual(readPack().pending_blocking_findings, [{ ...findings[0], lesson_id: 'P001' }]);
    assert.equal(readPack().last_review.reviewer, 'reviewer-cli');
    assert.equal(readPack().last_review.reviewer_model, 'review-model');
    assert.deepEqual(readJsonSafe(ctx.paths.techDebtJsonPath).items.map(({ status }) => status), ['IN_ROUND', 'IN_ROUND']);
    const shellStatus = cli('status', '--format', 'shell');
    assert.deepEqual(shellStatus.pending, { manifest_change: null, lesson_drafts: 0, open_todos: 0, in_round_tech_debt: 2 });
    assert.deepEqual(shellStatus.lessons, { project_dir: 'loop-lessons', active: 1, added: 1, pending_share: 0 });
    const repair = cli('dispatch', '--dry-run');
    const repairTask = fs.readFileSync(path.join(repair.run_dir, 'task.md'), 'utf8');
    assert.match(repairTask, /## 要修的问题\r?\n- .*Retry skips verification/);
    assert.match(repairTask, /## 顺手一起修（不阻断）\r?\n- .*Clarify retry log/);
    // The blocking finding with a rule is a card at once, matched to the directory of its locator.
    const [card] = loadCards(ctx).project;
    assert.deepEqual([card.id, card.status, card.do, card.files], ['P001', 'active', findings[0].rule, ['src/**']]);
    assert.match(card.source, /^W5 一档第 1 次审查 · reviewer-cli（review-model）/);
    assert.match(repairTask, /## 这个项目以前踩过的坑（照着做）\r?\n- \*\*P001\*\* Retry skips verification。要怎么做：Verify after each retry 为什么：审查员没写为什么，见出处里的审查报告。（卡片：`loop-lessons\/P001-Retry-skips-verification\.md`）/);
    assert.deepEqual(readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'dispatch_dry_run').at(-1).lessons_used, ['P001']);

    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    const roundTwo = cli('dispatch', '--stage', 'review', '--dry-run');
    assert.ok(roundTwo.dry_run.args.includes('review-thread'));
    assert.ok(roundTwo.dry_run.args.includes('model_reasoning_effort="medium"'));
    assert.ok(!cli('dispatch', '--stage', 'review', '--dry-run', '--fresh').dry_run.args.includes('resume'));
    assert.match(fail('dispatch', '--dry-run', '--fresh', '--resume').stderr, /不能同时传/);
    assert.equal(readEvents(ctx.paths.eventsPath).find(e => e.run_id === run.run_id && e.type === 'dispatch_started').executor_effort, 'high');
    reviewer.auto_resume = false;
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    assert.ok(!cli('dispatch', '--stage', 'review', '--dry-run').dry_run.args.includes('resume'));
    delete reviewer.auto_resume;
    reviewer.model = 'other-model';
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    assert.ok(!cli('dispatch', '--stage', 'review', '--dry-run').dry_run.args.includes('resume'));
    reviewer.model = 'review-model';
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    const reviewTask = fs.readFileSync(path.join(roundTwo.run_dir, 'task.md'), 'utf8');
    assert.match(reviewTask, /Round 2\/2/);
    assert.match(reviewTask, /两条不同的问题要用不同的 `title`/);
    assert.match(reviewTask, /Verify ONLY the listed prior findings and any new `BLOCKER` or `HIGH` regressions introduced by the repair/);
    assert.match(reviewTask, /## Prior Round Blocking Findings to Verify Closed\s+每条在 `prior` 里按下面示例里的 `title` 给结论（同名的问题带着位置）/);
    assert.match(reviewTask, /## 顺手一起修（不阻断）\s+只核对下列条目，每条在 `prior` 里按下面示例里的 `title` 给 `fixed` 或 `open`。只有写了 `fixed` 的才记成已修。\s+- .*Clarify retry log/);
    assert.match(reviewTask, /"prior": \[\{"title":"Retry skips verification","result":"fixed"\},\{"title":"Clarify retry log","result":"fixed"\},\{"title":"Forward elapsed time","result":"fixed"\}\]/);

    // A later review must give a verdict on each problem the last one left; a report missing one uses no review.
    fs.writeFileSync(report, reviewMarkdown('pass', [findings[2]], undefined, [{ title: 'Retry skips verification', result: 'fixed' }]));
    const missing = JSON.parse(fail('record', 'review', '--report', report, '--reviewer', 'reviewer-cli').stdout).errors;
    assert.deepEqual(missing.filter((error) => error.startsWith('prior:')), [
      'prior: 漏了「Clarify retry log」的结论（上一轮留下的每个问题都要给 fixed 或 open）。',
      'prior: 漏了「Forward elapsed time」的结论（上一轮留下的每个问题都要给 fixed 或 open）。'
    ]);
    assert.equal(readPack().review_rounds, 1);
    fs.writeFileSync(report, reviewMarkdown('pass', [findings[2]], undefined, [
      { title: 'Retry skips verification', result: 'fixed' }, { title: 'Clarify retry log', result: 'fixed' },
      { title: 'Forward elapsed time', result: 'open' }
    ]));
    // The coordinator's own report is refused and uses no review.
    const selfReview = fail('record', 'review', '--report', report);
    assert.match(JSON.parse(selfReview.stdout).errors.join('\n'), /审查员不能是总控自己（「self」）/);
    assert.equal(readPack().review_rounds, 1);
    assert.equal(cli('record', 'review', '--report', report, '--reviewer', 'reviewer-cli').outcome, 'review_passed');
    assert.equal(readPack().status, 'READY_TO_COMMIT');
    assert.equal(readPack().review_rounds, 2);
    assert.equal(readPack().last_review.reviewer, 'reviewer-cli');
    assert.equal(readPack().last_review.reviewer_model, 'review-model');
    const debt = readJsonSafe(ctx.paths.techDebtJsonPath);
    assert.equal(debt.legacy_markdown, legacy);
    assert.deepEqual(debt.items.map(({ finding, status, fixed_in_pack, confirmed_by }) => [finding.title, status, fixed_in_pack, confirmed_by]), [
      ['Clarify retry log', 'FIXED', 'W5', 'W5 一档第 2 次审查'], ['Forward elapsed time', 'PENDING', undefined, undefined]
    ]);
    const rendered = fs.readFileSync(ctx.paths.techDebtMdPath, 'utf8');
    assert.ok(rendered.includes(`## 旧记录\n\n${legacy}`));
    assert.match(rendered, /~~\*\*\[LOW\]\*\* Clarify retry log: Include the attempt number~~ — 已修（W5 一档第 2 次审查确认）/);
    assert.deepEqual(readPack().last_review.prior.map(({ result }) => result), ['fixed', 'fixed', 'open']);
    assert.match(rendered, /\[MEDIUM\].*Forward elapsed time — 待办/);
    const outcomes = readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'review_recorded');
    assert.deepEqual(outcomes.map(({ reviewer: instance, reviewer_model: model, verdict }) => [instance, model, verdict]), [
      ['reviewer-cli', 'review-model', 'FAIL'], ['reviewer-cli', 'review-model', 'PASS']
    ]);
    assert.match(runCliText(['report'], repoDir), /新开 4 次，请求续用 0 次；首审通过 0\/1/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('「已修」要审查员明说: only a fixed verdict settles an earlier problem, and an open one blocks again', () => {
  const { ctx } = setupCtx([{ id: 'W', title: 'Prior verdicts' }]);
  const pack = () => ctx.state.packs.W;
  const debt = () => readJsonSafe(ctx.paths.techDebtJsonPath).items.map(({ finding, status, not_raised: notRaised, confirmed_by: by }) =>
    [finding.title, status, notRaised ?? false, by ?? null]);
  startOrAdvanceActivePack(ctx);
  recordImplementOutcome(ctx, { passed: true });
  recordVerifyOutcome(ctx, { passed: true, summary: 'ok' });
  recordReviewOutcome(ctx, { verdict: 'fail', findings: [
    { severity: 'HIGH', title: 'Lost write', locator: 'src/a.mjs', rule: '下次写盘后读回来核对' },
    { severity: 'HIGH', title: 'Lost write', locator: 'src/b.mjs' },
    { severity: 'MEDIUM', title: 'Vague log' },
    { severity: 'LOW', title: 'Old comment' }
  ] });
  // Two problems with one title are told apart by their location.
  assert.deepEqual(priorReviewItems(ctx, pack()).map(({ key, blocking }) => [key, blocking]),
    [['Lost write（src/a.mjs）', true], ['Lost write（src/b.mjs）', true], ['Vague log', false], ['Old comment', false]]);
  assert.equal(loadCards(ctx).project.length, 1);

  // Unknown or repeated titles are sent back with the missing ones.
  const parsed = parseReviewReport(reviewMarkdown('pass', [], undefined, [
    { title: 'Lost write', result: 'fixed' }, { title: 'Lost write', result: 'open' }, { title: 'Made up', result: 'fixed' }
  ]), undefined, { priorTitles: ['Lost write', 'Vague log', 'Old comment'] });
  assert.deepEqual(parsed.errors, [
    'prior: 漏了「Vague log」的结论（上一轮留下的每个问题都要给 fixed 或 open）。',
    'prior: 漏了「Old comment」的结论（上一轮留下的每个问题都要给 fixed 或 open）。',
    'prior: 「Lost write」给了不止一次结论。',
    'prior: 「Made up」不是上一轮留下的问题。'
  ]);
  assert.match(parseReviewReport(reviewMarkdown('pass', [], undefined, [{ title: 'Lost write', result: 'done' }])).errors.join('\n'), /result: expected fixed or open/);

  // An earlier blocking problem said to be open blocks again without being written twice.
  recordImplementOutcome(ctx, { passed: true });
  recordVerifyOutcome(ctx, { passed: true, summary: 'ok' });
  const reopened = recordReviewOutcome(ctx, { verdict: 'pass', findings: [], prior: [
    { title: 'Lost write（src/a.mjs）', result: 'open' }, { title: 'Lost write（src/b.mjs）', result: 'fixed' },
    { title: 'Vague log', result: 'fixed' }, { title: 'Old comment', result: 'open' }
  ] });
  assert.equal(reopened.outcome, 'escalated_tier2_on_review_cap');
  assert.deepEqual(pack().pending_blocking_findings.map(({ title, locator }) => [title, locator]), [['Lost write', 'src/a.mjs']]);
  // Carrying a problem over as open writes no second card for its rule; a withdrawal would take that card away.
  assert.equal(loadCards(ctx).project.length, 1);
  assert.equal(pack().pending_blocking_findings[0].lesson_id, 'P001');
  assert.deepEqual(pack().last_review.repair_undo.lesson_ids, ['P001']);
  assert.deepEqual(debt(), [['Vague log', 'FIXED', false, 'W 一档第 2 次审查'], ['Old comment', 'IN_ROUND', false, null]]);

  // A review that gives no verdict (the old way) leaves an earlier item open: not raised is not fixed.
  recordImplementOutcome(ctx, { passed: true });
  recordVerifyOutcome(ctx, { passed: true, summary: 'ok' });
  assert.equal(recordReviewOutcome(ctx, { verdict: 'pass', findings: [] }).outcome, 'review_passed');
  assert.deepEqual(debt(), [['Vague log', 'FIXED', false, 'W 一档第 2 次审查'], ['Old comment', 'PENDING', true, null]]);
  assert.match(fs.readFileSync(ctx.paths.techDebtMdPath, 'utf8'), /Old comment — 待办（审查没再提，不算已修）/);
});

test('要你定: a reviewer\'s choices must be complete, or the report is sent back', () => {
  const choice = (fields) => ({ title: '算不算完工', detail: '两种都说得通。', options: [{ id: 'a', label: '算' }, { id: 'b', label: '不算' }], recommended: 'a', ...fields });
  const parse = (choices) => parseReviewReport(`VERDICT: PASS\n\n\`\`\`json\n${JSON.stringify({
    verdict: 'pass', summary: 's', findings: [], choices
  })}\n\`\`\`\n`);
  assert.deepEqual(parse([choice({ current: 'a', recommended: 'b' })]).choices, [choice({ current: 'a', recommended: 'b' })]);
  // Option IDs are kept in lower case, the way they are answered.
  assert.deepEqual(parse([choice({ options: [{ id: 'A', label: '算' }, { id: 'B', label: '不算' }], current: 'A', recommended: 'B' })]).choices,
    [choice({ current: 'a', recommended: 'b' })]);
  assert.deepEqual(parse([choice({ options: [{ id: 'a', label: '算' }] })]).errors, ['JSON block at line 3, choice 1, options: 要 2–3 个选项，现在是 1 个。']);
  assert.deepEqual(parse([choice({ recommended: 'c' })]).errors, ['JSON block at line 3, choice 1, recommended: 「c」不在选项里。']);
  assert.deepEqual(parse([choice({ recommended: undefined })]).errors, ['JSON block at line 3, choice 1, recommended: 要写你建议哪个选项。']);
  assert.deepEqual(parse([choice({ detail: ' ' })]).errors, ['JSON block at line 3, choice 1, detail: 要写为什么这件事要人定。']);
  for (const reserved of ['other', 'abort']) {
    assert.deepEqual(parse([choice({ options: [{ id: reserved, label: '别的' }, { id: 'b', label: '不算' }], recommended: 'b' })]).errors,
      ['JSON block at line 3, choice 1, options: 选项 id 只用小写字母、数字、- 和 _（开头是字母或数字），不能重复，也不能叫 other、abort。']);
  }
});

test('要你定: the loop stops for each choice, an answer is not a repair, and the briefs carry it', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['src/a.mjs'] }], { verification: { commands: [] } });
  const cli = (...args) => runCli(args, repoDir);
  const brief = (result) => fs.readFileSync(path.join(result.run_dir, 'task.md'), 'utf8');
  const pack = () => readJsonSafe(ctx.paths.statePath).packs.W;
  const done = { title: '删掉方案后算不算完工', detail: '现在算完工，也可以要求先处理放弃的包。', options: [{ id: 'a', label: '算完工' }, { id: 'b', label: '不算完工' }], current: 'a', recommended: 'a' };
  const pass = { title: '取消最后一栋后能不能放行', detail: '两种都说得通。', options: [{ id: 'keep', label: '还能放行' }, { id: 'stop', label: '不能放行' }], recommended: 'stop' };
  const report = (verdict, findings, choices) => {
    const file = path.join(REVIEW_REPORTS, `choice-${++reviewReportCount}.md`);
    fs.writeFileSync(file, `VERDICT: ${verdict.toUpperCase()}\n\n\`\`\`json\n${JSON.stringify({
      verdict, summary: 's', findings, acceptance: [{ id: 'AC1', result: 'pass', evidence: 'fixture' }], choices
    }, null, 2)}\n\`\`\`\n`);
    return ['record', 'review', '--report', file, '--reviewer', 'reviewer-cli'];
  };
  try {
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed');
    const stopped = cli(...report('pass', [], [done, pass]));
    assert.equal(stopped.outcome, 'paused_choice_needed');
    const question = cli('status', '--format', 'shell').question;
    assert.equal(question.kind, 'CHOICE_NEEDED');
    assert.equal(question.title, '要你定：删掉方案后算不算完工');
    assert.match(question.body, /为什么停：审查员认为这是做法上的取舍，不是代码写错了，要你拿主意。\n现在什么情况：\n现在算完工，也可以要求先处理放弃的包。\n现在的做法是「算完工」。\n这次审查一共有 2 条要你定，这是第 1 条。\n怎么选：\n- 「算完工」：现在就是这样，选它不用再改。\n- 「不算完工」：执行者照这个改一版，再审。\n- 「另一种」：写你想要的做法，执行者照你的话改一版，再审。\n这一版不算修复次数，这一档多给一次审查。\n建议：「算完工」（审查员建议）。$/);
    assert.deepEqual(question.options.map(({ id, needs_text: text }) => [id, text]), [['a', false], ['b', false], ['other', true]]);
    assert.equal(question.recommended, 'a');
    // Without an answer the loop keeps asking the same question, and the report and evidence pack say it waits.
    assert.equal(cli('next').question.id, question.id);
    assert.equal(cli('next').question.id, question.id);
    assert.match(runCliText(['report'], repoDir), /\| W \| 要你定 \|/);
    cli('evidence');
    assert.match(fs.readFileSync(path.join(repoDir, '.loop', 'evidence.md'), 'utf8'), /\| W \| 第 1 次 \| 删掉方案后算不算完工 \| 还没答 \|/);
    assert.match(runCliFailure(['answer', '--question', question.id, '--option', 'other'], repoDir).stderr, /--text/);

    // The first answer brings the second choice; the last one sends the package back to be built.
    assert.equal(cli('answer', '--question', question.id, '--option', 'b', '--text', '放弃的包也得有个交代').outcome, 'choice_answered');
    const second = cli('status', '--format', 'shell').question;
    assert.equal(second.title, '要你定：取消最后一栋后能不能放行');
    assert.equal(second.recommended, 'stop');
    assert.equal(cli('answer', '--question', second.id, '--option', 'other', '--text', '弹窗问一次再放行').outcome, 'resumed_implement');
    assert.deepEqual([pack().status, pack().tier1_repairs, pack().tier1_reviews, pack().tier1_review_limit], ['IMPLEMENT', 0, 1, 3]);
    assert.equal(pack().passed_by, undefined);
    const dev = brief(cli('dispatch', '--dry-run'));
    assert.equal(dev.split('放弃的包也得有个交代').length, 2);
    assert.equal(dev.split('弹窗问一次再放行').length, 2);
    assert.match(dev, /## 你定的\n用户对审查员提的取舍做了决定，照着改。\n\n- 删掉方案后算不算完工\n  你选：不算完工\n  你的原话：放弃的包也得有个交代\n- 取消最后一栋后能不能放行\n  你选：另一种：弹窗问一次再放行\n\n## Package Specification/);
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed');
    assert.match(brief(cli('dispatch', '--stage', 'review', '--dry-run')), /## 你定的\n用户对审查员提的取舍做了决定。核对改动跟下面一致，不一致就当挡住的问题报。/);
    assert.equal(cli(...reviewArgs('pass')).outcome, 'review_passed');
    assert.ok(readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'choice_answered').length === 2);
    assert.match(runCliText(['report'], repoDir), /- W 问过你 2 条取舍：「删掉方案后算不算完工」你选「不算完工」；「取消最后一栋后能不能放行」你选「另一种：弹窗问一次再放行」/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }

  // Keeping the current way after a pass goes straight to commit; after a failure the repair is charged as usual.
  const kept = setupCtx([{ id: 'W', scope_files: ['src/a.mjs'] }], { verification: { commands: [] } });
  try {
    const keep = (...args) => runCli(args, kept.repoDir);
    keep('next');
    keep('record', 'implement', '--passed');
    keep('record', 'verify', '--passed');
    keep(...report('pass', [], [done]));
    const asked = keep('status', '--format', 'shell').question;
    assert.deepEqual(keep('answer', '--question', asked.id, '--option', 'a').outcome, 'ready_to_commit');
    assert.equal(readJsonSafe(kept.ctx.paths.statePath).packs.W.passed_by.kind, 'review');

    const failed = setupCtx([{ id: 'W', scope_files: ['src/a.mjs'] }], { verification: { commands: [] } });
    try {
      const run = (...args) => runCli(args, failed.repoDir);
      run('next');
      run('record', 'implement', '--passed');
      run('record', 'verify', '--passed');
      run(...report('fail', [{ severity: 'HIGH', title: '保存丢数据', locator: 'src/a.mjs' }], [done]));
      const repairAsk = run('status', '--format', 'shell').question;
      assert.equal(readJsonSafe(failed.ctx.paths.statePath).packs.W.tier1_repairs, 1);
      assert.match(repairAsk.body, /这次审查还有挡住的问题，这一版跟要修的问题一起改，修复次数照常算。/);
      assert.equal(run('answer', '--question', repairAsk.id, '--option', 'b').outcome, 'resumed_implement');
      const state = readJsonSafe(failed.ctx.paths.statePath).packs.W;
      assert.deepEqual([state.status, state.tier1_repairs], ['IMPLEMENT', 1]);
      const repair = brief(run('dispatch', '--dry-run'));
      assert.match(repair, /## 你定的[\s\S]*你选：不算完工[\s\S]*## 要修的问题\n- .*保存丢数据/);
      // Withdrawing the only blocking finding makes it a pass: the repair charge goes, and the chosen way still gets built.
      const withdrawn = run('review', 'withdraw', '--finding', '1', '--missing-locator', '--reason', '文件不存在');
      assert.equal(withdrawn.outcome, 'resumed_implement');
      const after = readJsonSafe(failed.ctx.paths.statePath).packs.W;
      assert.deepEqual([after.status, after.tier1_repairs, after.tier1_review_limit], ['IMPLEMENT', 0, 3]);
    } finally {
      fs.rmSync(failed.repoDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(kept.repoDir, { recursive: true, force: true });
  }
});

test('要你定: a wrong finding can be withdrawn while its review\'s trade-off waits, and the choice is then asked as after a pass', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['src/a.mjs'] }], { verification: { commands: [] } });
  const cli = (...args) => runCli(args, repoDir);
  const file = path.join(REVIEW_REPORTS, `choice-withdraw-${++reviewReportCount}.md`);
  fs.writeFileSync(file, `VERDICT: FAIL\n\n\`\`\`json\n${JSON.stringify({
    verdict: 'fail', summary: 's', findings: [{ severity: 'HIGH', title: '旧接口没删', locator: 'src/legacy.mjs' }],
    acceptance: [{ id: 'AC1', result: 'pass', evidence: 'fixture' }],
    choices: [{ title: '算不算完工', detail: '两种都说得通。', options: [{ id: 'a', label: '算' }, { id: 'b', label: '不算' }], current: 'a', recommended: 'a' }]
  })}\n\`\`\`\n`);
  try {
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed');
    assert.equal(cli('record', 'review', '--report', file, '--reviewer', 'reviewer-cli').outcome, 'paused_choice_needed');
    const gateBefore = cli('status','--format','shell').question;
    assert.match(runCliText(['report','--brief'],repoDir),/^待你决定/);
    assert.deepEqual(cli('status','--format','shell').question,gateBefore);
    const withdrawn = cli('review', 'withdraw', '--finding', '1', '--missing-locator', '--reason', '文件不存在');
    assert.equal(withdrawn.outcome, 'paused_choice_needed');
    const pack = readJsonSafe(ctx.paths.statePath).packs.W;
    assert.deepEqual([pack.tier1_repairs, pack.gate.resume_status], [0, 'READY_TO_COMMIT']);
    const question = cli('status', '--format', 'shell').question;
    assert.match(question.body, /这一版不算修复次数，这一档多给一次审查。/);
    assert.equal(cli('answer', '--question', question.id, '--option', 'a').outcome, 'ready_to_commit');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('problems with one title and one place are numbered, and in-round items with one title keep their own verdicts', () => {
  const { ctx } = setupCtx([{ id: 'W', title: 'Same titles' }]);
  startOrAdvanceActivePack(ctx);
  recordImplementOutcome(ctx, { passed: true });
  recordVerifyOutcome(ctx, { passed: true, summary: 'ok' });
  recordReviewOutcome(ctx, { verdict: 'fail', findings: [
    { severity: 'HIGH', title: '缺校验', locator: 'src/a.mjs' },
    { severity: 'HIGH', title: '缺校验', locator: 'src/a.mjs' },
    { severity: 'LOW', title: '日志', locator: 'src/x.mjs' },
    { severity: 'LOW', title: '日志', locator: 'src/y.mjs' }
  ] });
  const items = priorReviewItems(ctx, ctx.state.packs.W);
  assert.deepEqual(items.map(({ key }) => key),
    ['缺校验（src/a.mjs）（第 1 条）', '缺校验（src/a.mjs）（第 2 条）', '日志（src/x.mjs）', '日志（src/y.mjs）']);
  recordImplementOutcome(ctx, { passed: true });
  recordVerifyOutcome(ctx, { passed: true, summary: 'ok' });
  recordReviewOutcome(ctx, { verdict: 'pass', findings: [], prior: [
    { title: '缺校验（src/a.mjs）（第 1 条）', result: 'fixed' }, { title: '缺校验（src/a.mjs）（第 2 条）', result: 'fixed' },
    { title: '日志（src/x.mjs）', result: 'fixed' }, { title: '日志（src/y.mjs）', result: 'open' }
  ] });
  assert.deepEqual(readJsonSafe(ctx.paths.techDebtJsonPath).items.map(({ finding, status }) => [finding.locator, status]),
    [['src/x.mjs', 'FIXED'], ['src/y.mjs', 'PENDING']]);
  assert.match(parseReviewReport(`VERDICT: PASS\n\n\`\`\`json\n${JSON.stringify({ verdict: 'pass', findings: [], choices: [{
    title: 't', detail: 'd', options: [{ id: '--dry-run', label: 'x' }, { id: 'b', label: 'y' }], recommended: 'b'
  }] })}\n\`\`\`\n`).errors.join('\n'), /开头是字母或数字/);
});

test('a review after the first needs a report with prior verdicts, also without criteria for the reviewer', () => {
  const { repoDir } = setupCtx([{
    id: 'W', acceptance_criteria: ['AC1 · 人看一眼'], acceptance_details: [{ id: 'AC1', evidence: [], checker: 'human' }]
  }], { verification: { commands: [] } });
  const cli = (...args) => runCli(args, repoDir);
  try {
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed');
    assert.equal(cli('record', 'review', '--reviewer', 'reviewer-cli', '--verdict', 'fail',
      '--findings', JSON.stringify([{ severity: 'HIGH', title: 'Lost write', locator: 'src/a.mjs' }])).outcome, 'repair_tier1');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed');
    assert.match(runCliFailure(['record', 'review', '--reviewer', 'reviewer-cli', '--verdict', 'pass'], repoDir).stderr,
      /上一轮还有问题，审查结果要用审查报告登记/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('review severity floor overrides fail on MEDIUM/LOW only, and 2-round review cap stops adversarial loops', () => {
  // Case A: MEDIUM/LOW only -> overrides fail -> PASS + tech-debt.md
  const a = setupCtx([{ id: 'W01', title: 'Severity floor', risk: 'low', estimated_files: 5 }]);
  try {
    startOrAdvanceActivePack(a.ctx);
    recordImplementOutcome(a.ctx, { passed: true });
    recordVerifyOutcome(a.ctx, { passed: true, summary: 'ok' });
    const rev = recordReviewOutcome(a.ctx, {
      verdict: 'fail',
      findings: [
        { severity: 'MEDIUM', title: 'Naming nitpick', locator: 'src/a.js:foo' },
        { severity: 'LOW', title: 'Minor doc typo', locator: 'README.md' }
      ],
      summary: 'Only style notes'
    });
    assert.equal(rev.outcome, 'review_passed');
    assert.equal(rev.severity_floor_overridden, true);
    assert.equal(rev.tech_debt_recorded, 2);
    assert.equal(a.ctx.state.packs.W01.status, 'READY_TO_COMMIT');
    const debt = fs.readFileSync(a.ctx.paths.techDebtMdPath, 'utf8');
    assert.match(debt, /Naming nitpick/);
    assert.match(debt, /Minor doc typo/);
  } finally {
    fs.rmSync(a.repoDir, { recursive: true, force: true });
  }

  // Case B: tier1 hits 2/2 review cap -> escalates to tier2, which brings its own two reviews
  const b = setupCtx([{ id: 'W01', title: 'Review cap on tier1', risk: 'low', estimated_files: 5 }]);
  try {
    startOrAdvanceActivePack(b.ctx);
    recordImplementOutcome(b.ctx, { passed: true });
    recordVerifyOutcome(b.ctx, { passed: true, summary: 'build ok' });

    // Review R1 fails with empty findings -> synthesizes HIGH finding and schedules tier1 repair #1
    const r1 = recordReviewOutcome(b.ctx, { verdict: 'fail', findings: [], summary: 'Missing auth check' });
    assert.equal(r1.outcome, 'repair_tier1');
    assert.equal(b.ctx.state.packs.W01.pending_blocking_findings.length, 1);

    // Repair 1 -> Verify -> Review R2 fails with HIGH -> escalates to tier2
    recordImplementOutcome(b.ctx, { passed: true });
    recordVerifyOutcome(b.ctx, { passed: true, summary: 'build ok' });
    const r2 = recordReviewOutcome(b.ctx, {
      verdict: 'fail',
      findings: [
        { severity: 'HIGH', title: 'Missing transaction boundary', locator: 'Service.save' },
        { severity: 'LOW', title: 'Add transaction metrics' }
      ]
    });
    assert.equal(r2.outcome, 'escalated_tier2_on_review_cap');
    assert.equal(b.ctx.state.packs.W01.current_tier, 'tier2');

    // Tier2 fixes & passes VERIFY -> goes to its own first review instead of asking the human
    recordImplementOutcome(b.ctx, { passed: true });
    const vFinal = recordVerifyOutcome(b.ctx, { passed: true, summary: 'all checks green' });
    assert.equal(vFinal.outcome, 'ready_for_review');
    assert.deepEqual([vFinal.tier, vFinal.next_tier_review_round, vFinal.next_review_round], ['tier2', 1, 3]);
    assert.equal(buildNextDirective(b.ctx, b.ctx.state.packs.W01, b.ctx.manifest.packs[0]).non_divergent_closure_only, true);
    assert.equal(readJsonSafe(b.ctx.paths.techDebtJsonPath).items[0].status, 'IN_ROUND');
    // The tier2 reviewer reports the in-round item again, so it is still open at commit.
    assert.equal(recordReviewOutcome(b.ctx, { verdict: 'pass', findings: [{ severity: 'LOW', title: 'Add transaction metrics' }] }).outcome, 'review_passed');
    assert.deepEqual(b.ctx.state.packs.W01.passed_by, { kind: 'review', tier: 'tier2', tier_round: 1, review_run_id: null, implement_run_id: null });
    runCli(['record', 'commit', '--sha', '111111111111'], b.repoDir);
    const committed = readJsonSafe(b.ctx.paths.statePath).packs.W01;
    assert.deepEqual([committed.tier1_reviews, committed.tier2_reviews, committed.review_rounds], [2, 1, 3]);
    assert.equal(readJsonSafe(b.ctx.paths.techDebtJsonPath).items[0].status, 'PENDING');
    assert.match(fs.readFileSync(b.ctx.paths.techDebtMdPath, 'utf8'), /Add transaction metrics — 待办/);
  } finally {
    fs.rmSync(b.repoDir, { recursive: true, force: true });
  }

  // Case C: tier2 hits 2/2 review cap -> pauses immediately
  const c = setupCtx([{ id: 'W01', title: 'Review cap on tier2', risk: 'high', estimated_files: 10 }]);
  try {
    startOrAdvanceActivePack(c.ctx);
    assert.equal(c.ctx.state.packs.W01.current_tier, 'tier2');
    recordImplementOutcome(c.ctx, { passed: true });
    recordVerifyOutcome(c.ctx, { passed: true, summary: 'ok' });
    recordReviewOutcome(c.ctx, {
      verdict: 'fail',
      findings: [{ severity: 'HIGH', title: 'Issue 1' }]
    });
    recordImplementOutcome(c.ctx, { passed: true });
    recordVerifyOutcome(c.ctx, { passed: true, summary: 'ok' });
    const r2 = recordReviewOutcome(c.ctx, {
      verdict: 'fail',
      findings: [{ severity: 'BLOCKER', title: 'Still broken' }]
    });
    assert.equal(r2.outcome, 'paused_review_cap_reached');
    assert.equal(c.ctx.state.packs.W01.gate.reason, ALLOWED_GATE_REASONS.REVIEW_CAP_REACHED);
    // "再修一轮" brings one more fix, verification and review.
    resumeFromGate(c.ctx, { action: 'repair', decision: 'Allow a final repair' });
    const extra = c.ctx.state.packs.W01;
    assert.deepEqual([extra.tier2_repairs, extra.tier2_reviews, extra.tier2_review_limit], [2, 2, 3]);
    recordImplementOutcome(c.ctx, { passed: true });
    assert.equal(recordVerifyOutcome(c.ctx, { passed: true }).outcome, 'ready_for_review');
    const r3 = recordReviewOutcome(c.ctx, { verdict: 'fail', findings: [{ severity: 'HIGH', title: 'Still broken after the extra round' }] });
    assert.equal(r3.outcome, 'paused_review_cap_reached');
    resumeFromGate(c.ctx, { action: 'commit', decision: 'Final repair verified' });
    assert.equal(c.ctx.state.packs.W01.passed_by.kind, 'human');
    recordCommitOutcome(c.ctx, { sha: '222222222222' });
    assert.equal(c.ctx.state.packs.W01.tier2_repairs, 2);
    // Findings without a rule leave no lesson card.
    assert.equal(fs.existsSync(path.join(c.repoDir, 'loop-lessons')), false);
  } finally {
    fs.rmSync(c.repoDir, { recursive: true, force: true });
  }
});

test('review report validation, routing and task briefs share configured blocking severities', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', tags: ['retry'] }], {
    review: { blocking_severities: ['medium'] },
    verification: { commands: [] }
  });
  const cli = (...args) => runCli(args, repoDir);
  const report = path.join(repoDir, 'review.md');
  const medium = { severity: 'MEDIUM', title: 'Retry loses result', rule: '下次重试时先保存上一次的结果' };
  const high = { severity: 'HIGH', title: 'Log evidence gap' };
  try {
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed');
    assert.deepEqual(cli('next').blocking_severities, ['MEDIUM']);
    const preview = cli('dispatch', '--dry-run');
    const task = fs.readFileSync(path.join(preview.run_dir, 'task.md'), 'utf8');
    assert.match(task, /Use `FAIL` if any finding is `MEDIUM`/);
    fs.writeFileSync(report, reviewMarkdown('pass', [medium]));
    const invalid = runCliFailure(['record', 'review', '--report', report, '--reviewer', 'reviewer-cli'], repoDir);
    assert.match(JSON.parse(invalid.stdout).errors.join('\n'), /PASS cannot include/);
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.review_rounds, 0);

    fs.writeFileSync(report, reviewMarkdown('fail', [medium, high]));
    assert.equal(cli('record', 'review', '--report', report, '--reviewer', 'reviewer-cli').outcome, 'repair_tier1');
    const pack = readJsonSafe(ctx.paths.statePath).packs.W;
    assert.deepEqual(pack.pending_blocking_findings, [{ ...medium, lesson_id: 'P001' }]);
    // Without a locator the card matches the package's tags.
    const cards = loadCards(ctx).project;
    assert.deepEqual(cards.map(({ id, status, do: action, files, tags }) => [id, status, action, files, tags]),
      [['P001', 'active', medium.rule, [], ['retry']]]);
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed');
    fs.writeFileSync(report, reviewMarkdown('pass', [high], undefined, [{ title: medium.title, result: 'fixed' }, { title: high.title, result: 'open' }]));
    assert.equal(cli('record', 'review', '--report', report, '--reviewer', 'reviewer-cli').outcome, 'review_passed');
    assert.equal(readJsonSafe(ctx.paths.techDebtJsonPath).items[0].status, 'PENDING');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('dispatch previews warn about incomplete briefs, scan references and create the external artifact directory', () => {
  const root = makeTempDir('grow-loop-brief-');
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  const paths = getStatePaths(stateDir);
  const cli = (...args) => runCli([...args, '--state-dir', stateDir], repoDir);
  try {
    fs.mkdirSync(path.join(repoDir, 'src', 'a'), { recursive: true });
    const pack = startablePack({ id: 'W3', scope_files: ['src\\a\\b.py', 'src/*.mjs', 'src/missing.ts'] });
    const manifestPath = path.join(root, 'delivery.json');
    writeJsonAtomic(manifestPath, { packs: [pack] });
    cli('init', '--manifest', manifestPath);
    const next = cli('next');
    assert.equal(next.action, 'IMPLEMENT');
    assert.equal(next.warnings.length, 3);

    const initial = cli('dispatch', '--dry-run');
    const task = fs.readFileSync(path.join(initial.run_dir, 'task.md'), 'utf8');
    assert.deepEqual(initial.warnings, next.warnings);
    const headings = ['避坑提示', '要一起改的文件', '要保住的旧行为', '已经定了的', '可能要一起改的文件', '转来的发现', '产物放哪'];
    assert.deepEqual([...task.matchAll(/^## (.+)$/gm)].map((match) => match[1]).filter((heading) => headings.includes(heading)), headings);
    assert.match(task, /没扫（当前目录不是 Git 仓库）/);
    const artifactsDir = path.join(paths.artifactsDir, 'W3');
    assert.ok(fs.statSync(artifactsDir).isDirectory());
    assert.ok(task.includes(artifactsDir.replace(/\\/g, '/') + '/'));
    assert.match(task, /报告、截图和草稿.*仓库/);

    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    const files = {
      'src/a/b.py': 'b.py',
      'src/scoped.mjs': 'b.py',
      'together.mjs': 'b.py',
      'uses-file.md': 'See b.py',
      'uses-module.txt': 'import src.a.b',
      'uses-function.js': 'renderWidget(); preserve_widget();',
      'unrelated.js': 'renderWidgetExtra();'
    };
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(repoDir, file), content);
    Object.assign(pack, {
      pitfalls: [
        '跟现有规则一致', '检查 renderWidget()', '核对 preserve_widget', '参见 `together.mjs`',
        '复用 src/together-file.mjs', '沿用 foo.bar'
      ],
      co_change_files: ['together.mjs'],
      preserve_behaviors: ['旧调用保持顺序']
    });
    writeJsonAtomic(paths.manifestPath, { packs: [pack] });
    cli('manifest-ack', '--reason', '确认任务书三栏');
    // Dispatch recreates the directory if it has been removed since the preview.
    fs.rmdirSync(artifactsDir);
    const second = cli('dispatch', '--dry-run');
    assert.equal(second.run_dir, initial.run_dir);
    assert.deepEqual(second.warnings, ['第 1 条避坑提示未点名代码：跟现有规则一致']);
    assert.deepEqual(cli('next').warnings, second.warnings);
    assert.ok(fs.statSync(artifactsDir).isDirectory());
    const updated = fs.readFileSync(path.join(second.run_dir, 'task.md'), 'utf8');
    const candidates = updated.split('## 可能要一起改的文件')[1].split('## 转来的发现')[0];
    assert.match(candidates, /可能要一起改，请确认/);
    assert.match(candidates, /uses-file\.md.*命中 `b\.py`/);
    assert.match(candidates, /uses-module\.txt.*命中 `src\.a\.b`/);
    assert.match(candidates, /uses-function\.js.*命中 `renderWidget`/);
    assert.doesNotMatch(candidates, /together\.mjs|scoped\.mjs|src\/a\/b\.py|unrelated\.js/);
    const live = cli('dispatch', '--instance', 'self');
    assert.equal(live.result.status, 'host_action_required');
    assert.deepEqual(live.warnings, second.warnings);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scope matcher uses Git glob rules and keeps literal entries exact', () => {
  const repoDir = path.resolve('fixture-repo');
  const cases = [
    ['src/*.mjs', ['src/a.mjs', 'src/.hidden.mjs'], ['src/sub/b.mjs', 'other/a.mjs']],
    ['**/x.mjs', ['x.mjs', 'a/b/x.mjs'], ['a/xx.mjs']],
    ['src/**/x.mjs', ['src/x.mjs', 'src/a/b/x.mjs'], ['other/src/x.mjs', 'src/a/xx.mjs']],
    ['tests/**', ['tests/x.test.mjs', 'tests/unit/nested/x.test.mjs'], ['tests', 'tests-extra/x.test.mjs']],
    ['src/a?b.mjs', ['src/acb.mjs'], ['src/a/b.mjs', 'src/ab.mjs', 'src/aéb.mjs']],
    ['src/[a-c].mjs', ['src/a.mjs', 'src/c.mjs'], ['src/d.mjs', 'src/ab.mjs']],
    ['src/[!a].mjs', ['src/b.mjs'], ['src/a.mjs', 'src/ab.mjs']],
    ['src/[[:digit:]].mjs', ['src/9.mjs'], ['src/a.mjs']],
    ['src/{a,b}.mjs', ['src/{a,b}.mjs'], ['src/a.mjs', 'src/b.mjs']],
    ['src', ['src'], ['src/a.mjs']]
  ];
  for (const [pattern, included, excluded] of cases) {
    const matcher = scopeMatcher(repoDir, [pattern]);
    for (const file of included) assert.equal(matcher.has(file), true, `${pattern} should match ${file}`);
    for (const file of excluded) assert.equal(matcher.has(file), false, `${pattern} should skip ${file}`);
  }
  for (const pattern of ['a*', 'a?', '[a']) assert.equal(hasGlob(pattern), true);
  for (const literal of ['a]', '{a,b}', 'src/a.mjs']) assert.equal(hasGlob(literal), false);

  const matcher = scopeMatcher(repoDir, ['.\\src\\*.mjs', path.join(repoDir, 'other', 'file.mjs'), '../outside.mjs']);
  assert.equal(matcher.has(path.join(repoDir, 'src', 'a.mjs')), true);
  assert.equal(matcher.has('other\\sub\\..\\file.mjs'), true);
  assert.equal(matcher.has('../outside.mjs'), false);
  assert.equal(scopeMatcher(repoDir, ['**']).has(path.resolve(repoDir, '..', 'outside.mjs')), false);
  assert.equal(repoRelativePath(path.join(repoDir, 'src', 'a.mjs'), repoDir), 'src/a.mjs');
  assert.equal(repoRelativePath('C:\\fixture-repo\\src\\a.mjs', 'C:\\fixture-repo'), 'src/a.mjs');
  assert.equal(repoRelativePath('Z:\\outside.mjs', 'C:\\fixture-repo'), null);
  assert.equal(repoRelativePath('src\\..\\..', repoDir), null);
  assert.equal(repoRelativePath('../outside.mjs', repoDir), null);
  assert.equal(repoRelativePath('/outside.mjs'), null);
});

test('dispatch warns about scope directories and unscoped tests named by package checks', () => {
  const pack = {
    id: 'A',
    scope_files: ['src/core.mjs', 'tests/', './checks\\allowed.test.mjs'],
    co_change_files: ['fixtures\\existing', 'later\\', 'test/test_allowed.py'],
    pitfalls: ['跟现有规则一致'],
    verify_commands: [
      'pytest test_core.py "tests/cases.py::test_create" --target="tests/test with spaces.py"::test_one',
      "node --test lib/fixture-private-marker.test.mjs lib/sample.spec.ts 'test/sample_test.go' __tests__/smoke",
      'node --test checks/allowed.test.mjs src/helper.mjs',
      'pytest .\\test\\test_allowed.py tests/cases.py::test_delete tests/generated ../tests/outside.py',
      "node --test 'elsewhere/*.test.mjs' 'elsewhere/{a,b}.test.mjs'",
      '# pytest tests/comment.py'
    ]
  };
  const { repoDir, ctx } = setupCtx([pack, {
    ...pack, id: 'GLOB', scope_files: ['src/core.mjs'], co_change_files: ['tests/**', 'later\\']
  }], {
    verification: { commands: ['pytest tests/global.py'] },
    redaction: { extra_patterns: ['fixture-private-marker'] }
  });
  const cli = (...args) => runCli(args, repoDir);
  try {
    fs.mkdirSync(path.join(repoDir, 'fixtures', 'existing'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'tests', 'generated'), { recursive: true });
    pack.verify_commands.push(`pytest ${shellQuote(path.join(repoDir, 'test', 'test_allowed.py').replaceAll('\\', '/'))}`);
    pack.verify_commands.push(`pytest ${shellQuote(path.join(repoDir, 'tests', 'absolute.py').replaceAll('\\', '/'))}`);
    writeJsonAtomic(ctx.paths.manifestPath, { ...ctx.manifest, packs: [startablePack(pack), ctx.manifest.packs[1]] });
    cli('manifest-ack', '--reason', '确认验证命令');
    const initial = cli('next');
    assert.equal(initial.action, 'IMPLEMENT');

    const oldWarnings = ['「要保住的旧行为」未填写。', '第 1 条避坑提示未点名代码：跟现有规则一致'];
    const directoryWarning = (file) => `范围里的「${file}」是目录，请列出具体文件。`;
    const testWarning = (file) => `验证命令点名的「${file}」不在本包范围，执行者改不了它；要改请用 pack scope 扩范围。`;
    const preview = cli('dispatch', '--dry-run');
    assert.deepEqual(preview.warnings, [
      ...oldWarnings,
      ...['tests/', 'fixtures\\existing', 'later\\'].map(directoryWarning),
      ...[
        'test_core.py', 'tests/cases.py', 'tests/test with spaces.py', 'lib/[REDACTED:INTERNAL].test.mjs',
        'lib/sample.spec.ts', 'test/sample_test.go', '__tests__/smoke', 'tests/absolute.py'
      ].map(testWarning)
    ]);
    assert.deepEqual(initial.warnings, preview.warnings);
    assert.deepEqual(cli('dispatch', '--dry-run', '--pack', 'GLOB').warnings, [
      ...oldWarnings,
      directoryWarning('later\\'),
      ...[
        'test_core.py', 'lib/[REDACTED:INTERNAL].test.mjs', 'lib/sample.spec.ts',
        'test/sample_test.go', '__tests__/smoke', 'checks/allowed.test.mjs', 'test/test_allowed.py'
      ].map(testWarning)
    ]);
    assert.deepEqual(taskBriefWarnings({ co_change_files: ['fixtures\\existing', 'later\\'] }, {}), [
      '「避坑提示」未填写。', '「要保住的旧行为」未填写。', directoryWarning('later\\')
    ]);
    const live = cli('dispatch');
    assert.equal(live.result.status, 'host_action_required');
    assert.deepEqual(live.warnings, preview.warnings);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('reference scan finds extensionless imports after pitfall names and skips generic or compound stems', () => {
  const repoDir = makeTempDir('grow-loop-ref-scan-');
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
    fs.writeFileSync(path.join(repoDir, file), content);
  };
  const scope_files = [
    'src/services/orderService.ts', 'src/order.ts', 'src/index.ts', 'src/utils.ts',
    'src/orderService.test.ts', 'src/global.d.ts', 'pkg/route_planning.py', 'src/main/java/com/foo/OrderRepo.java',
    'src/{view}.ts'
  ];
  const co_change_files = ['generated/**/*.ts'];
  const pitfalls = ['调用 planRoute() 前先核对出发时间'];
  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    for (const file of scope_files) write(file, '');
    const callers = {
      'pages/extensionless.ts': "import { place } from '../src/services/orderService';",
      'pages/esm.ts': "import { place } from '../src/services/orderService.js';",
      'pages/order-user.ts': "import { total } from '../src/order';",
      'pages/view.ts': "import '../src/{view}.ts';",
      'app/Main.java': 'import com.foo.OrderRepo;',
      'app/module.py': 'from pkg import route_planning',
      'pkg/relative.py': 'from .route_planning import plan'
    };
    for (const [file, content] of Object.entries(callers)) write(file, content);
    write('pages/generic.ts', "import a from '../src/index'; import b from '../src/utils'; import '../src/global';");
    write('pages/border.css', '.cell { border: 0; }');
    write('generated/skipped.ts', 'planRoute(start);');
    write('generated/nested/skipped.ts', 'planRoute(start);');
    const scan = () => scanReferences(repoDir, path.join(repoDir, '.loop'), { scope_files, co_change_files, pitfalls });
    assert.deepEqual(Object.fromEntries(scan().matches), {
      'pages/extensionless.ts': 'orderService',
      'pages/esm.ts': 'orderService',
      'pages/order-user.ts': 'order',
      'pages/view.ts': '{view}.ts',
      'app/Main.java': 'OrderRepo',
      'app/module.py': 'route_planning',
      'pkg/relative.py': 'route_planning'
    });

    write('calls/planner.ts', 'planRoute(start);');
    for (let index = 0; index < 30; index += 1) write(`more/caller${index}.py`, 'import route_planning');
    const capped = scan().matches;
    assert.equal(capped.size, 30);
    assert.equal(capped.get('calls/planner.ts'), 'planRoute');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('initial, repair and review briefs keep verbatim decisions after an audited acceptance change', () => {
  const question = '这里是否继续沿用单选？';
  const plan = { question: '排序规则？', decision: '保留排序；先比较日期，再比较名称。', at: null };
  const { repoDir, ctx } = setupCtx([{
    id: 'A',
    open_questions: [question],
    decisions: [plan],
    acceptance_criteria: ['旧验收'],
    preserve_behaviors: ['兼容现有单选']
  }], { redaction: { extra_patterns: ['w3private'] } });
  const cli = (...args) => runCli(args, repoDir);
  const task = (...args) => fs.readFileSync(path.join(cli('dispatch', '--dry-run', ...args).run_dir, 'task.md'), 'utf8');
  const original = '  先保留「单选」；\n第二行：照旧调用 `selectOne()`。  ';
  try {
    assert.equal(cli('next').gate.reason, ALLOWED_GATE_REASONS.AMBIGUITY);
    assert.equal(cli('resume', '--decision', original).outcome, 'approved');
    const approval = readJsonSafe(ctx.paths.statePath).packs.A.resolved_gates.AMBIGUITY;
    assert.equal(approval.decision, original);

    ctx.manifest.packs[0].acceptance_criteria = ['新的可验证条件'];
    writeJsonAtomic(ctx.paths.manifestPath, ctx.manifest);
    cli('manifest-ack', '--reason', '把验收改为可直接核对的条件');
    const event = readEvents(ctx.paths.eventsPath).find(({ type }) => type === 'manifest_changed');
    const acceptance = event.changes.changed_packs[0].fields.find(({ field }) => field === 'acceptance_criteria');
    assert.ok(acceptance);
    assert.equal(event.reason, '把验收改为可直接核对的条件');

    const initial = task();
    assert.match(initial, /INITIAL.*tier1/);
    assert.match(initial, /新的可验证条件/);

    const interrupted = cli('record', 'implement', '--infra-error', 'INFRA_TIMEOUT');
    assert.equal(interrupted.outcome, 'paused_infra_blocked');
    const repairDecision = '沿用本地入口；w3private 仅用于当前排查。';
    assert.match(runCliFailure(['resume', '--action', 'repair', '--decision', repairDecision], repoDir).stderr, /INFRA_BLOCKED/);
    assert.equal(cli('resume', '--action', 'retry', '--decision', repairDecision).outcome, 'resumed_implement');
    cli('record', 'implement', '--failed', '--summary', '需要修复');
    cli('record', 'implement', '--failed', '--summary', '用完一档修复次数');
    const repair = task();
    assert.match(repair, /REPAIR.*tier1/);
    assert.match(repair, /INFRA_BLOCKED.*retry/);
    assert.ok(repair.includes('沿用本地入口；[REDACTED:INTERNAL] 仅用于当前排查。'));
    assert.doesNotMatch(repair, /w3private/);

    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    const r1 = task();
    assert.match(r1, /Round 1\/2/);
    cli(...reviewArgs('fail', [{ severity: 'HIGH', title: '需要补验一个边界' }]));
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    // The granted repair used up tier1's repairs, so the failed review escalated to tier2's own reviews.
    const r2 = task();
    assert.match(r2, /tier2 Round 1\/2/);
    assert.match(r2, /ROUND 2 NON-DIVERGENT CLOSURE RULE.*Verify ONLY/);
    assert.match(r2, /## Prior Round Blocking Findings to Verify Closed/);
    for (const content of [initial, repair, r1, r2]) {
      assert.match(content, /## 已经定了的\n与本任务书其他描述冲突时，以这里的原话为准。/);
      assert.ok(content.includes('\n' + original + '\n'));
      assert.ok(content.includes(question));
      assert.ok(content.includes(approval.approved_at));
      assert.ok(content.includes(plan.question) && content.includes('\n' + plan.decision + '\n'));
    }
    for (const content of [r1, r2]) {
      assert.match(content, /## 要保住的旧行为\n.*逐条核对/);
      assert.match(content, /兼容现有单选/);
      assert.match(content, /VERDICT: PASS.*VERDICT: FAIL/);
      assert.match(content, /```json\n\{ "verdict":/);
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('resume saves nonempty decisions for repair, retry, commit and switch_instance', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A' }]);
  try {
    const pack = ctx.state.packs.A;
    const gate = { reason: ALLOWED_GATE_REASONS.BUDGET_EXCEEDED, allowed_resume_actions: ['repair', 'commit', 'abort'] };
    const infra = { reason: ALLOWED_GATE_REASONS.INFRA_BLOCKED, allowed_resume_actions: ['retry', 'switch_instance', 'abort'] };
    const expected = [
      ['repair', 'resumed_implement', 'IMPLEMENT'],
      ['retry', 'resumed_implement', 'IMPLEMENT'],
      ['commit', 'ready_to_commit', 'READY_TO_COMMIT'],
      ['switch_instance', 'switched_instance', 'IMPLEMENT']
    ];
    for (const [action, outcome, status] of expected) {
      const active = gate.allowed_resume_actions.includes(action) ? gate : infra;
      Object.assign(pack, { status: 'PAUSED_FOR_HUMAN', gate: active });
      const decision = `  已确认：${action}。  `;
      assert.equal(resumeFromGate(ctx, { action, decision, instance: 'tier1-backup' }).outcome, outcome);
      const persisted = readJsonSafe(ctx.paths.statePath).packs.A;
      assert.equal(persisted.status, status);
      assert.equal(persisted.gate, null);
      const saved = persisted.decisions.at(-1);
      assert.deepEqual({ ...saved, at: undefined }, { action, gate_reason: active.reason, decision, at: undefined });
      assert.ok(Number.isFinite(Date.parse(saved.at)));
    }
    assert.equal(pack.active_instance, 'tier1-backup');
    Object.assign(pack, { status: 'PAUSED_FOR_HUMAN', gate: infra });
    resumeFromGate(ctx, { action: 'retry', decision: '   ' });
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.A.decisions.length, 4);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('core ideas from the plan go into every dev and review brief and change only with the human\'s words', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W1', scope_files: ['a.txt'] }, { id: 'W2', scope_files: ['b.txt'] }], { verification: { commands: [] } });
  const cli = (...args) => runCli(args, repoDir);
  const brief = (result) => fs.readFileSync(path.join(result.run_dir, 'task.md'), 'utf8');
  let planCount = 0;
  const plan = (lines, { confirmed = true, packs = ['W1', 'W2'] } = {}) => {
    const file = path.join(repoDir, `plan-${++planCount}.json`);
    writeJsonAtomic(file, {
      project: 'unit-test-proj', upstream_source: 'grow-me session fixture / revision 1',
      core_ideas: { confirmed, items: lines.map((text, index) => ({ id: `I${index + 1}`, text, sources: ['decided-a'] })), changes: [] },
      packs: packs.map((id) => ({ id, title: id, goal: id, scope_files: [`${id}.txt`], acceptance_criteria: ['AC1 · 看得到'], tags: ['t'], risk: 'low' }))
    });
    return file;
  };
  const four = ['错题本只记下次怎么做。', '宁少勿滥。', '放在看得见的地方。', '不自动销账。'];
  try {
    const firstPlan = plan(four);
    assert.deepEqual(readHandoff(firstPlan).core_ideas, {
      version: 1, confirmed: true, items: four.map((text, index) => ({ id: `I${index + 1}`, text })), changes: []
    });
    assert.match(runCliFailure(['ideas', '--handoff', firstPlan], repoDir).stderr, /--reason/);
    const adopted = cli('ideas', '--handoff', firstPlan, '--reason', '照方案用');
    assert.deepEqual([adopted.changed, adopted.version, adopted.confirmed], [true, 1, true]);
    assert.equal(cli('ideas', '--handoff', firstPlan, '--reason', '再跑一次').changed, false);

    cli('next');
    assert.match(brief(cli('dispatch', '--dry-run')),
      /## 核心想法（别做反）\n这是用户定的，这件事最要紧的几条。\n\n1\. 错题本只记下次怎么做。\n2\. 宁少勿滥。\n3\. 放在看得见的地方。\n4\. 不自动销账。\n\n## Package Specification/);
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed');
    const review = brief(cli('dispatch', '--stage', 'review', '--dry-run'));
    assert.match(review, /## Scope & Goal[\s\S]*## 核心想法（别做反）[\s\S]*4\. 不自动销账。\n\n改动跟哪条对着干，就当普通问题报，在 `detail` 里写明违背第几条；没有对着干就不用提。/);
    cli(...reviewArgs('pass'));
    cli('record', 'commit', '--sha', '111111111111');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W1.core_ideas_version, 1);

    // New packs keep the current core ideas, and the output says the plan's are different.
    const imported = cli('import', '--handoff', plan(['别的想法一。', '别的想法二。', '别的想法三。'], { packs: ['W3'] }), '--reason', '加一个包');
    assert.match(imported.warnings[0], /核心想法跟现在用的不一样，这次没有换/);
    assert.equal(cli('status', '--format', 'shell').core_ideas.version, 1);

    // A change takes the human's words; later briefs use the new lines, and the report lists W1 as done under version 1.
    const changed = cli('ideas', '--handoff', plan(four.slice(0, 3), { confirmed: false }), '--reason', '「不自动销账」挪到错题本的规矩里');
    assert.deepEqual([changed.changed, changed.version, changed.confirmed], [true, 2, false]);
    const event = readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'core_ideas_changed').at(-1);
    assert.deepEqual([event.from_version, event.to_version, event.reason], [1, 2, '「不自动销账」挪到错题本的规矩里']);
    cli('next');
    const next = brief(cli('dispatch', '--dry-run'));
    assert.doesNotMatch(next, /## 核心想法|错题本只记下次怎么做|宁少勿滥/);
    const short = runCliText(['report','--brief'], repoDir);
    assert.match(short,/核心想法 v2（未确认） · W1 按旧版完成/);
    assert.doesNotMatch(short,/不自动销账|要不要返工/);
    assert.doesNotMatch(next, /不自动销账/);
    assert.deepEqual(cli('status', '--format', 'shell').core_ideas, { version: 2, confirmed: false, stale_packs: ['W1'] });
    assert.match(runCliText(['report'], repoDir),
      /### 核心想法\n\n- 现在用第 2 版，共 3 条（AI 归纳，你还没看过）\n- 最近一次改：\d{4}-\d\d-\d\d，「不自动销账」挪到错题本的规矩里；去掉「不自动销账。」\n- 按旧版做完的包：W1（第 1 版），要不要返工由你定\n/);

    // A package records the version it was built under, even when the ideas change before its commit.
    cli('record', 'implement', '--passed');
    cli('ideas', '--handoff', plan(['只留一条想法。', '再加一条。', '第三条。']), '--reason', '又改了');
    cli('record', 'verify', '--passed');
    cli(...reviewArgs('pass'));
    cli('record', 'commit', '--sha', '222222222222');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W2.core_ideas_version, 2);
    assert.deepEqual(cli('status', '--format', 'shell').core_ideas.stale_packs, ['W1', 'W2']);
    // Only the order changes: the report says so.
    cli('ideas', '--handoff', plan(['再加一条。', '只留一条想法。', '第三条。']), '--reason', '换个顺序');
    assert.match(runCliText(['report'], repoDir), /- 最近一次改：\d{4}-\d\d-\d\d，换个顺序；调整了顺序\n/);
    // Taking out one of two equal lines is a removal, not a new order.
    cli('ideas', '--handoff', plan(['同一条。', '同一条。', '第三条。']), '--reason', '先写重了');
    cli('ideas', '--handoff', plan(['同一条。', '第三条。', '再补一条。']), '--reason', '去掉重复');
    assert.match(runCliText(['report'], repoDir), /- 最近一次改：\d{4}-\d\d-\d\d，去掉重复；去掉「同一条。」；新加「再补一条。」\n/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('lesson cards are Chinese Markdown files that every command reads again', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W1', scope_files: ['src/a.mjs'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const preview = () => fs.readFileSync(path.join(cli('dispatch', '--dry-run').run_dir, 'task.md'), 'utf8');
  const lessonDir = path.join(repoDir, 'loop-lessons');
  try {
    cli('next');
    assert.equal(cli('lesson', 'list').project_notice, '本项目还没有卡片');
    assert.match(runCliFailure(['lesson', 'add', '--title', '改 src 时先跑格式检查', '--do', '提交前先跑 npm run lint', '--why', 'w', '--files', 'src/**'], repoDir).stderr, /--human/);
    assert.match(runCliFailure(['lesson', 'add', '--title', 't', '--do', 'd', '--files', 'src/**', '--human', '记住这个'], repoDir).stderr, /--why/);
    assert.match(runCliFailure(['lesson', 'add', '--title', 't', '--do', 'd', '--why', 'w', '--human', '记住这个'], repoDir).stderr, /至少一项/);
    assert.match(runCliFailure(['lesson', 'add', '--title', 't', '--do', 'd', '--why', 'w', '--tags', 'x', '--for', 'qa', '--human', '记住'], repoDir).stderr, /--for/);
    assert.match(runCliFailure(['record', 'lesson', '--summary', 'old'], repoDir).stderr, /lesson add/);
    assert.match(runCliFailure(['lesson', 'confirm', '--id', 'L001'], repoDir).stderr, /lesson add/);

    const added = cli('lesson', 'add', '--title', '改 src 时先跑格式检查', '--do', '提交前先跑 npm run lint',
      '--why', '上次格式不对被退回两次。后来补了检查。', '--files', 'src/**', '--human', '记住这个');
    const name = 'P001-改-src-时先跑格式检查.md';
    assert.deepEqual(added.card, { id: 'P001', status: '在用', scope: '本项目', title: '改 src 时先跑格式检查', path: `loop-lessons/${name}` });
    const file = path.join(lessonDir, name);
    assert.equal(fs.readFileSync(file, 'utf8'), [
      '---', '编号: P001', '状态: 在用', '给谁: [开发, 审查]', '对得上文件: [src/**]', '出处: W1 · 人工记录', '你的原话: 记住这个', '---',
      '# 改 src 时先跑格式检查', '', '## 要怎么做', '提交前先跑 npm run lint', '', '## 为什么', '上次格式不对被退回两次。后来补了检查。', ''
    ].join('\n'));
    const brief = preview();
    assert.match(brief, /不要改 `loop-lessons\/` 里的错题卡片/);
    assert.match(brief, /## 这个项目以前踩过的坑（照着做）\r?\n- \*\*P001\*\* 改 src 时先跑格式检查。要怎么做：提交前先跑 npm run lint 为什么：上次格式不对被退回两次。（卡片：`loop-lessons\/P001-改-src-时先跑格式检查\.md`）/);
    assert.doesNotMatch(brief, /Injected Lessons/);

    // A hand edit applies at once, and the prepared brief is rebuilt without the card.
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('状态: 在用', '状态: 停用\n停用原因: 测试'));
    assert.equal(cli('lesson', 'list').project[0].status, '停用（测试）');
    assert.doesNotMatch(preview(), /P001/);

    // A broken card is skipped and named, and its number is not reused.
    fs.writeFileSync(path.join(lessonDir, 'P009-坏.md'), '随便写的\n');
    for (const output of [cli('status'), cli('next'), cli('lesson', 'list')]) {
      assert.ok(output.warnings.some((warning) => /P009-坏\.md 格式不对，已跳过/.test(warning)), JSON.stringify(output.warnings));
    }
    assert.equal(cli('lesson', 'add', '--title', '查标签', '--do', '照做', '--why', '漏过一次', '--tags', 'core', '--for', 'review', '--human', '记住').card.id, 'P010');
    const disabled = cli('lesson', 'disable', '--id', 'P010', '--reason', '规矩过时');
    assert.equal(disabled.card.status, '停用（规矩过时）');
    assert.match(fs.readFileSync(path.join(lessonDir, 'P010-查标签.md'), 'utf8'), /状态: 停用\n停用原因: 规矩过时\n给谁: \[审查\]\n/);
    assert.match(runCliFailure(['lesson', 'disable', '--id', 'P404', '--reason', 'x'], repoDir).stderr, /没有编号为 P404 的卡片/);

    const events = readEvents(ctx.paths.eventsPath);
    assert.deepEqual(events.filter(({ type }) => type === 'lesson_added').map(({ lesson_id: id, by }) => [id, by]), [['P001', 'human'], ['P010', 'human']]);
    assert.ok(events.some(({ type, lesson_id: id, reason }) => type === 'lesson_disabled' && id === 'P010' && reason === '规矩过时'));

    // A number deleted by hand is not handed out again.
    fs.rmSync(path.join(lessonDir, 'P010-查标签.md'));
    fs.rmSync(path.join(lessonDir, 'P009-坏.md'));
    const secret = cli('lesson', 'add', '--title', '配置里别写死密钥', '--do', '从环境变量读', '--files', 'src/**', '--human', '记住',
      '--why', '上次贴了 {"token": "abcd1234efgh"} 和 "password": "open sesame now"');
    assert.equal(secret.card.id, 'P011');
    const secretText = fs.readFileSync(path.join(repoDir, secret.card.path), 'utf8');
    assert.doesNotMatch(secretText, /abcd1234efgh|sesame/);
    assert.match(secretText, /\n上次贴了 \{"token": \[REDACTED:SECRET\]\n/);
    // Card text goes into Git, so after a secret key the rest of the line goes, and an open quoted value's next lines too.
    const yaml = cli('lesson', 'add', '--title', '配置文件别带密码', '--do', '用环境变量', '--files', 'config/**', '--human', '记住',
      '--why', "配置里写过：\npassword: \"first part\n  second part\"\nkey: 'it''s fine'\npassword: 'it''s secret'\n后面照常。");
    const yamlText = fs.readFileSync(path.join(repoDir, yaml.card.path), 'utf8');
    assert.doesNotMatch(yamlText, /first part|second part|s secret/);
    assert.match(yamlText, /## 为什么\n配置里写过：\npassword: \[REDACTED:SECRET\]\n\[REDACTED:SECRET\]\nkey: \[REDACTED:SECRET\]\npassword: \[REDACTED:SECRET\]\n后面照常。\n/);
    // Any name with a secret word in it counts, and an escaped quote does not end a quoted value.
    const env = cli('lesson', 'add', '--title', '环境变量别进卡片', '--do', '用占位', '--files', 'deploy/**', '--human', '记住',
      '--why', "export AWS_SECRET_ACCESS_KEY=fixture-tail\n密码：中文密码值\npassword: \"a \\\" still\n  more-secret\"\npassword: 'it''s\n  more'' tail-secret'\n完。");
    const envText = fs.readFileSync(path.join(repoDir, env.card.path), 'utf8');
    assert.doesNotMatch(envText, /fixture-tail|中文密码值|more-secret|tail-secret/);
    assert.match(envText, /\n完。\n$/);
    // The mask reads the raw text: names with Chinese around the word, every assignment on a line,
    // and an escaped quote right inside the value.
    const raw = cli('lesson', 'add', '--title', '再测几种写法', '--do', '照做', '--files', 'deploy/**', '--human', '记住',
      '--why', '数据库密码配置：zh-tail\nexport TOKEN=demo PASSWORD="first\n  second-line\n  third-line"\npassword: "abcd\\"ef\n  esc-line\n  end"\n完。');
    const rawText = fs.readFileSync(path.join(repoDir, raw.card.path), 'utf8');
    assert.doesNotMatch(rawText, /zh-tail|demo|first|second-line|third-line|abcd|esc-line/);
    assert.match(rawText, /\n完。\n$/);
    // A disable reason is masked the same way before it goes onto the card.
    cli('lesson', 'disable', '--id', env.card.id, '--reason', 'password: "demo-word\\" demo-tail');
    assert.doesNotMatch(fs.readFileSync(path.join(repoDir, env.card.path), 'utf8'), /demo-word|demo-tail/);
    // A section that opens with indented code keeps that indentation, so the next section stays its own.
    const indented = cli('lesson', 'add', '--title', '缩进示例', '--do', '    ~~~text\n    ~~~example', '--why', '理由。', '--files', 'docs/**', '--human', '记住');
    const reread = parseCard(fs.readFileSync(path.join(repoDir, indented.card.path), 'utf8')).card;
    assert.deepEqual([reread.do, reread.why], ['    ~~~text\n    ~~~example', '理由。']);

    const redactor = buildRedactor([]);
    for (const leak of [`"password": "it's open sesame"`, `"password": "say \\"hi\\" now"`, `{"private_key": "${'k'.repeat(300)}"}`,
      '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----']) {
      assert.doesNotMatch(redactor.redactString(leak), /sesame|hi|kkkk|abc/, leak);
    }

    // A number any event of this loop mentions is not handed out again, even when no card has it.
    appendEvent(ctx.stateDir, ctx.config, { type: 'dispatch_started', pack_id: 'W1', stage: 'implement', lessons_used: ['P015'] });
    assert.equal(cli('lesson', 'add', '--title', '再加一张', '--do', '照做', '--why', '测编号', '--tags', 'core', '--human', '记住').card.id, 'P016');

    // A heading inside a code block stays part of the text; only a bare fence of the same kind closes it.
    const card = (why) => parseCard(`---\n编号: P020\n状态: 在用\n对得上文件: [src/**]\n出处: x\n---\n# 标题\n\n## 要怎么做\n照做\n\n## 为什么\n${why}\n`).card.why;
    assert.equal(card('报错是这样：\n```md\n## 不是标题\n```\n后面还有一句。'), '报错是这样：\n```md\n## 不是标题\n```\n后面还有一句。');
    assert.equal(card('~~~text\n~~~example\n## 还在代码里\n~~~\n完。'), '~~~text\n~~~example\n## 还在代码里\n~~~\n完。');
    // A fence indented four spaces is code inside the text and opens nothing.
    assert.equal(parseCard('---\n编号: P021\n状态: 在用\n对得上文件: [src/**]\n出处: x\n---\n# 标题\n\n## 要怎么做\n照这样写：\n\n    ~~~text\n\n## 为什么\n理由。\n').card.why, '理由。');
    assert.equal(deleteProjectCard(ctx, 'P099'), null);
    assert.ok(fs.existsSync(path.join(repoDir, secret.card.path)));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('sharing a card needs the human\'s words and moves it to the shared folder named in the settings', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W1' }]);
  const cli = (...args) => runCli(args, repoDir);
  const home = process.env.GROW_LOOP_HOME;
  const vaultRoot = makeTempDir('grow-loop-vault-');
  const vault = path.join(vaultRoot, '错题本');
  try {
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ shared_lessons_dir: vault }));
    cli('next');
    const added = cli('lesson', 'add', '--title', 'agy 不能跑命令', '--do', '只用读写文件的工具', '--why', '会话会被中止', '--tool', 'AGY', '--human', '记住这个');
    appendEvent(ctx.stateDir, ctx.config, { type: 'dispatch_started', pack_id: 'W1', stage: 'implement', lessons_used: ['P001'] });
    assert.equal(added.card.suggest_share, true);
    assert.equal(cli('status', '--format', 'shell').lessons.pending_share, 1);
    assert.match(fs.readFileSync(path.join(repoDir, 'loop-lessons', 'P001-agy-不能跑命令.md'), 'utf8'), /工具: agy\n给谁: \[开发, 审查\]\n建议共用: 是\n/);
    assert.match(runCliFailure(['lesson', 'share', '--id', 'P001'], repoDir).stderr, /要附上人的原话/);
    assert.match(runCliFailure(['lesson', 'share', '--id', 'P001', '--human'], repoDir).stderr, /要附上人的原话/);
    assert.match(runCliFailure(['lesson', 'share', '--id', 'P001', '--human', '  '], repoDir).stderr, /要附上人的原话/);
    // A hand edit on the project card is cleaned again when the card is shared.
    const projectCard = path.join(repoDir, 'loop-lessons', 'P001-agy-不能跑命令.md');
    fs.writeFileSync(projectCard, fs.readFileSync(projectCard, 'utf8').replace('# agy 不能跑命令', '# agy 不能跑命令 TOKEN=edited-title'));

    const shared = cli('lesson', 'share', '--id', 'P001', '--human', '同意 P001 共用');
    assert.deepEqual([shared.card.id, shared.card.scope], ['S001', '共用']);
    const [sharedName, ...more] = fs.readdirSync(vault);
    assert.deepEqual(more, []);
    assert.match(sharedName, /^S001-agy-不能跑命令-TOKEN=-REDA.*.md$/);
    assert.doesNotMatch(sharedName, /edited/);
    const text = fs.readFileSync(path.join(vault, sharedName), 'utf8');
    assert.match(text, /编号: S001\n/);
    assert.match(text, /出处: W1 · 人工记录 · 原编号 P001\n你的原话: 同意 P001 共用\n/);
    assert.doesNotMatch(text, /edited-title/);
    assert.doesNotMatch(text, /建议共用/);
    assert.equal(fs.existsSync(path.join(home, 'lessons')), false);
    assert.deepEqual(fs.readdirSync(path.join(repoDir, 'loop-lessons')), []);
    assert.match(runCliFailure(['lesson', 'share', '--id', 'S001', '--human', '再共用一次'], repoDir).stderr, /已经是共用的卡片/);
    const list = cli('lesson', 'list');
    assert.deepEqual([list.project, list.shared.map(({ id }) => id)], [[], ['S001']]);
    assert.equal(cli('status', '--format', 'shell').lessons.pending_share, 0);
    // The use before sharing counts under the shared number, in the report and the evidence pack.
    assert.deepEqual([...summarizeLessons(ctx, readEvents(ctx.paths.eventsPath)).used.get('W1')], ['S001']);
    const evidence = path.join(repoDir, 'evidence.md');
    generateEvidencePack(ctx, evidence);
    assert.match(fs.readFileSync(evidence, 'utf8'), /\| S001 \| agy 不能跑命令 TOKEN= \[REDACTED:SECRET\] \| W1 · 人工记录 · 原编号 P001 \| W1 \| 在用 \|/);
  } finally {
    fs.rmSync(path.join(home, 'settings.json'), { force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  }
});

test('briefs carry at most five cards: the executor\'s tool first, then files, then tags, each for its role', () => {
  assert.equal(patternsOverlap('src/**', 'src/a.mjs'), true);
  assert.equal(patternsOverlap('src/a.mjs', 'src/**'), true);
  assert.equal(patternsOverlap('src/a', 'src/ab.mjs'), false);
  assert.equal(patternsOverlap('src/a', 'src/a/b.mjs'), true);
  assert.equal(patternsOverlap('src/a*', 'src/ab.mjs'), true);
  assert.equal(patternsOverlap('src/main/', 'src/main/x.ts'), true);
  assert.equal(patternsOverlap('docs/**', 'src/a.mjs'), false);
  assert.equal(patternsOverlap('src\\ui\\**', './src/ui/a.ts'), true);

  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['src/ui/canvas.ts'], co_change_files: ['lib/helpers.ts'], tags: ['town'] }], {
    executors: {
      'tier1-cli': { kind: 'self', label: 'agy mock', tool: 'agy' },
      'reviewer-cli': { ...FIXTURE_REVIEWER, tool: 'codex' }
    },
    verification: { new_tests: 'forbidden', commands: [] }
  });
  const sharedDir = path.join(process.env.GROW_LOOP_HOME, 'lessons');
  try {
    const add = (title, fields) => addProjectCard(ctx, { title, do: '照做', source: 'fixture', ...fields });
    add('agy 的规矩', { tool: 'agy' });
    add('codex 的规矩', { tool: 'codex' });
    add('整个 src', { files: ['src/**'] });
    add('界面目录', { files: ['src/ui/**'] });
    add('画布文件', { files: ['src/ui/canvas.ts'] });
    add('小镇一', { tags: ['town'] });
    add('小镇二', { tags: ['town'] });
    add('小镇三', { tags: ['TOWN'] });
    add('文档', { files: ['docs/**'] });
    add('只给审查', { files: ['src/**'], for: ['review'] });
    add('一起改的文件', { files: ['lib/**'] });
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.writeFileSync(path.join(sharedDir, 'S001-agy.md'), '---\n编号: S001\n状态: 在用\n工具: agy\n出处: fixture\n---\n# 共用的 agy 规矩\n\n## 要怎么做\n照做\n');

    const pick = (role, instance) => selectCards(ctx, ctx.manifest.packs[0], { role, instance }).map(({ id }) => id);
    assert.deepEqual(pick('dev', 'tier1-cli'), ['P001', 'S001', 'P005', 'P004', 'P003']);
    assert.deepEqual(pick('review', 'reviewer-cli'), ['P002', 'P010', 'P005', 'P004', 'P003']);
    // No tool cards for an executor of another tool: tag matches fill in after the file matches.
    assert.deepEqual(pick('dev', 'tier2-cli'), ['P005', 'P004', 'P003', 'P008', 'P007']);
    assert.deepEqual(runCli(['next'], repoDir).injected_lessons.map(({ id }) => id), ['P001', 'S001', 'P005', 'P004', 'P003']);

    const runDir = path.join(ctx.paths.runsDir, 'W', 'brief');
    const brief = fs.readFileSync(buildTaskPrompt(ctx, { pack: ctx.state.packs.W, packDef: ctx.manifest.packs[0], stage: 'implement', runDir, instance: 'tier1-cli' }), 'utf8');
    assert.match(brief, /TEST POLICY \(`forbidden`\)/);
    const section = brief.split('## 这个项目以前踩过的坑（照着做）')[1].trim().split(/\r?\n/);
    assert.equal(section.length, 5);
    assert.match(section[1], /^- \*\*S001\*\* 共用的 agy 规矩。要怎么做：照做（卡片：`.+\/S001-agy\.md`）$/);
    // The reviewer is told which cards about this package already exist: no tool cards, nothing off the package.
    const review = fs.readFileSync(buildTaskPrompt(ctx, { pack: ctx.state.packs.W, packDef: ctx.manifest.packs[0], stage: 'review', runDir: path.join(ctx.paths.runsDir, 'W', 'review'), instance: 'reviewer-cli' }), 'utf8');
    const existing = review.split('意思一样的不要再写：')[1].trim().split(/\r?\n/).filter((line) => /^- P\d+ /.test(line));
    assert.deepEqual(existing.map((line) => line.split(' ')[1]), ['P003', 'P004', 'P005', 'P006', 'P007', 'P008', 'P010']);
  } finally {
    fs.rmSync(sharedDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('旧错题本提醒: the old lessons.json is no longer read and next says so once', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', tags: ['exam'] }]);
  try {
    writeJsonAtomic(ctx.paths.lessonsJsonPath, { next_id: 4, items: [
      { id: 'L001', status: 'confirmed', rule: 'Seed the fixture', scope: 'global', summary: 'Seed data missing' },
      { id: 'L002', status: 'OPEN', rule: 'Pin the clock', tags: ['exam'], summary: 'Date drift' },
      { id: 'L003', status: 'disabled', rule: 'Old', summary: 'Retired' }
    ] });
    const original = fs.readFileSync(ctx.paths.lessonsJsonPath, 'utf8');
    const first = runCli(['next'], repoDir);
    assert.match(first.lesson_notice, /^旧错题本 \.loop\/lessons\.json 不再使用（里面有 2 条），以后的规矩放在 loop-lessons\/ 里一条一张卡片。怎么搬见 CHANGELOG 0\.3\.0 一节。$/);
    assert.deepEqual(first.injected_lessons, []);
    assert.equal(runCli(['next'], repoDir).lesson_notice, undefined);
    assert.equal(fs.readFileSync(ctx.paths.lessonsJsonPath, 'utf8'), original);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a review card goes into the package commit without counting as out of scope or changed after review', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['src/app.mjs'] }], { verification: { commands: [] } });
  const cli = (...args) => runCli(args, repoDir);
  try {
    fixtureGit(repoDir, 'init', '-q');
    fs.mkdirSync(path.join(repoDir, 'src'));
    fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.loop/\n');
    fixtureCommit(repoDir, 'base', '.gitignore', 'src/app.mjs');
    cli('next');
    fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const a = 2;\n');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed');
    const finding = { severity: 'HIGH', title: '改了值没更新调用方', locator: 'src/app.mjs:1', detail: '调用方还按 1 算。', rule: '下次改导出的值时先搜一遍调用方' };
    const once = { severity: 'HIGH', title: '一次性的拼写错', locator: 'src/app.mjs:1' };
    assert.equal(cli(...reviewArgs('fail', [finding, once])).outcome, 'repair_tier1');
    const [card, ...others] = loadCards(ctx).project;
    assert.deepEqual(others, []);
    assert.deepEqual([card.id, card.title, card.do, card.why, card.files, card.for],
      ['P001', finding.title, finding.rule, finding.detail, ['src/**'], ['dev', 'review']]);
    assert.match(card.source, /^W 一档第 1 次审查 · reviewer-cli（reviewer-mock-model）/);

    // The card written between runs is not an out-of-scope change of the repair.
    fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const a = 3;\n');
    assert.equal(cli('record', 'implement', '--passed').outcome, 'ready_for_verify');
    cli('record', 'verify', '--passed');
    assert.equal(cli(...reviewArgs('pass', [], 'reviewer-cli', undefined,
      [{ title: finding.title, result: 'fixed' }, { title: once.title, result: 'fixed' }])).outcome, 'review_passed');
    fixtureCommit(repoDir, 'W', 'src/app.mjs', 'loop-lessons');
    assert.equal(cli('record', 'commit', '--from-git').outcome, 'committed');
    const pack = readJsonSafe(ctx.paths.statePath).packs.W;
    assert.ok(pack.commit.changed_files.includes(card.path), JSON.stringify(pack.commit.changed_files));
    assert.equal(pack.passed_by.kind, 'review');
    assert.equal(pack.passed_by.changed_after_review, undefined);
    // Committing does not settle the card.
    assert.equal(loadCards(ctx).project[0].status, 'active');
    const report = execFileSync(process.execPath, [CLI_PATH, 'report'], { cwd: repoDir, encoding: 'utf8', env: { ...process.env, GROW_LOOP_STATE_DIR: '' } });
    assert.match(report, /- 这次新加：P001「改了值没更新调用方」（W · reviewer-cli 审查写的）\n/);
    assert.match(report, /- 每包用了哪几条：无\n/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('redactor strips tokens, secrets, intranet IPs and custom patterns with zero scan hits in evidence', () => {
  const redactor = buildRedactor(['internal\\.corp\\.example']);
  const dirty = [
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature_part_xyz',
    'api_key=sk-1234567890abcdefghijklmnop',
    'db=postgres://admin:SuperSecret99@172.18.0.12:5432/app',
    'host=192.168.10.55 and https://internal.corp.example/api'
  ].join('\n');

  const cleaned = redactor.redactString(dirty);
  assert.doesNotMatch(cleaned, /eyJhbGci/);
  assert.doesNotMatch(cleaned, /sk-1234567890/);
  assert.doesNotMatch(cleaned, /SuperSecret99/);
  assert.doesNotMatch(cleaned, /172\.18\.0\.12/);
  assert.doesNotMatch(cleaned, /192\.168\.10\.55/);
  assert.doesNotMatch(cleaned, /internal\.corp\.example/);
  assert.equal(redactor.scanString(cleaned).length, 0);

  // Approval Envelope checks
  assert.equal(checkApprovalEnvelope({}, 'git_push').allowed, false);
  assert.equal(checkApprovalEnvelope({}, 'deploy').allowed, false);
  assert.equal(checkApprovalEnvelope({}, 'global_config_edit').allowed, false);
  assert.equal(checkApprovalEnvelope({}, 'local_commit').allowed, true);
});

test('full CLI E2E flow: init -> probe -> next -> dispatch dry-run -> record -> commit --from-git -> evidence', () => {
  const repoDir = makeTempDir('grow-loop-e2e-');
  try {
    // Initialize a real temporary git repository
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n', 'utf8');
    writeJsonAtomic(path.join(repoDir, 'package.json'), { type: 'module' });
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repoDir, stdio: 'ignore' });

    // 1. init with two real packs and the live-smoke profile
    const manifestPath = path.join(repoDir, 'delivery.json');
    writeJsonAtomic(manifestPath, {
      project: 'demo-app',
      packs: [
        {
          id: 'W01',
          title: 'Add greeting module',
          goal: 'Implement hello helper',
          depends_on: [],
          risk: 'low',
          estimated_files: 2,
          scope_files: ['hello.js'],
          acceptance_criteria: ['AC-W01-01: hello() returns greeting'],
          tags: ['core']
        },
        {
          id: 'W02',
          title: 'Wire CLI greeting',
          goal: 'Call hello helper from index.js',
          depends_on: ['W01'],
          risk: 'low',
          estimated_files: 2,
          scope_files: ['index.js'],
          acceptance_criteria: ['AC-W02-01: index.js outputs greeting'],
          tags: ['core']
        }
      ]
    });
    const initRes = runCli(['init', '--repo', repoDir, '--profile', 'live-smoke', '--manifest', manifestPath, '--state-dir', '.loop']);
    assert.equal(initRes.ok, true);
    assert.equal(initRes.gitignore.updated, true);
    assert.equal(initRes.state_dir, path.join(repoDir, '.loop'));

    // Use the self executor for deterministic CI testing
    const configPath = path.join(repoDir, '.loop', 'config.json');
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    cfg.executors = { self: { kind: 'self', label: 'Host Harness' } };
    cfg.routing.tier1 = 'self';
    cfg.routing.tier2 = 'self';
    useFixtureReviewer(cfg);
    cfg.code_intel = { tool: 'none' };
    cfg.verification.commands = [`${shellQuote(process.execPath)} --check hello.js`];
    writeJsonAtomic(configPath, cfg);

    // 2. probe
    const probeRes = runCli(['probe', '--repo', repoDir]);
    const selfProbe = probeRes.instances.find((i) => i.instance_id === 'self');
    assert.ok(selfProbe);
    assert.equal(selfProbe.available, true);

    // 3. W01 cycle
    const n1 = runCli(['next', '--repo', repoDir]);
    assert.equal(n1.action, 'IMPLEMENT');
    assert.equal(n1.pack_id, 'W01');
    assert.equal(n1.new_tests_policy, 'forbidden');

    const dry1 = runCli(['dispatch', '--repo', repoDir, '--stage', 'implement', '--dry-run']);
    assert.equal(dry1.dry_run.status, 'dry_run');

    fs.writeFileSync(path.join(repoDir, 'hello.js'), 'export const hello = (n) => `hi ${n}`;\n', 'utf8');
    runCli(['record', 'implement', '--repo', repoDir, '--passed', '--summary', 'Added hello.js']);
    const ver1 = runCli(['verify', '--repo', repoDir]);
    assert.equal(ver1.passed, true);

    const findingsFile = path.join(repoDir, '.loop', 'r1-findings.json');
    writeJsonAtomic(findingsFile, [{ severity: 'LOW', title: 'Could add JSDoc', locator: 'hello.js:hello' }]);
    const rev1 = runCli([...reviewArgs('pass', readJsonSafe(findingsFile), 'fixture-reviewer'), '--repo', repoDir]);
    assert.equal(rev1.outcome, 'review_passed');
    assert.equal(rev1.tech_debt_recorded, 1);

    const n1Commit = runCli(['next', '--repo', repoDir]);
    assert.equal(n1Commit.action, 'COMMIT');

    execFileSync('git', ['add', 'hello.js'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat(W01): add greeting helper'], { cwd: repoDir, stdio: 'ignore' });
    const c1 = runCli(['record', 'commit', '--repo', repoDir, '--from-git']);
    assert.equal(c1.outcome, 'committed');
    assert.equal(c1.next_pack_id, 'W02');

    // 4. W02 cycle (with 1 lesson card + secret string to verify redaction end-to-end)
    runCli([
      'lesson', 'add', '--repo', repoDir,
      '--title', 'Avoid leaking sk-secretkey123456789012345 in logs',
      '--do', 'Always redact tokens', '--why', 'A token reached the log once', '--tags', 'core', '--human', 'remember this'
    ]);

    const n2 = runCli(['next', '--repo', repoDir]);
    assert.equal(n2.action, 'IMPLEMENT');
    assert.equal(n2.pack_id, 'W02');
    assert.equal(n2.injected_lessons.length, 1);
    assert.doesNotMatch(n2.injected_lessons[0].title, /sk-secretkey/);
    const cardFile = path.resolve(repoDir, n2.injected_lessons[0].path.replace(/^~\//, () => os.homedir() + '/'));
    assert.doesNotMatch(fs.readFileSync(cardFile, 'utf8'), /sk-secretkey/);

    fs.writeFileSync(path.join(repoDir, 'index.js'), 'import { hello } from "./hello.js";\nconsole.log(hello("world"));\n', 'utf8');
    runCli(['record', 'implement', '--repo', repoDir, '--passed', '--summary', 'Added index.js']);
    const ver2 = runCli(['verify', '--repo', repoDir]);
    assert.equal(ver2.passed, true);
    runCli([...reviewArgs('pass', [], 'fixture-reviewer'), '--repo', repoDir]);

    execFileSync('git', ['add', 'index.js'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat(W02): wire index.js'], { cwd: repoDir, stdio: 'ignore' });
    const c2 = runCli(['record', 'commit', '--repo', repoDir, '--from-git']);
    assert.equal(c2.loop_status, 'COMPLETED');

    const nDone = runCli(['next', '--repo', repoDir]);
    assert.equal(nDone.action, 'COMPLETED');

    // 5. Generate evidence pack and assert redaction cleanliness
    const ev = runCli(['evidence', '--repo', repoDir]);
    assert.equal(ev.scanHits.length, 0);
    const md = fs.readFileSync(ev.path, 'utf8');
    assert.match(md, /\| \*\*W01\*\* \|/);
    assert.match(md, /\| \*\*W02\*\* \|/);
    assert.doesNotMatch(md, /sk-secretkey/);
    assert.match(md, /\[REDACTED:API_KEY\]/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Codex saves a split thread.started event before exit and resumes after interrupted dispatch', async () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W7', scope_files: ['app.js'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const mock = path.join(repoDir, 'mock-codex.cjs');
  const marker = path.join(repoDir, 'adapter-pid');
  const finish = path.join(repoDir, 'finish');
  const session = 'fixture-codex-thread';
  let running;
  let adapterPid;
  try {
    fs.writeFileSync(mock, [
      "const fs = require('node:fs');",
      'const args = process.argv.slice(2);',
      'if (args.includes("--version")) { console.log("fixture-codex 1.0"); process.exit(0); }',
      'const marker = ' + JSON.stringify(marker) + ';',
      'const finish = ' + JSON.stringify(finish) + ';',
      'const id = ' + JSON.stringify(session) + ';',
      'const resuming = args.includes("resume");',
      'if (resuming && args[args.indexOf("resume") + 1] !== id) process.exit(2);',
      'if (fs.existsSync(finish) && !resuming) process.exit(3);',
      'process.stdin.resume();',
      'process.stdout.write("{\\"type\\":\\"thread.");',
      'setTimeout(() => {',
      '  process.stdout.write("started\\",\\"thread_id\\":" + JSON.stringify(id) + "}\\r\\n");',
      '  fs.writeFileSync(marker, String(process.pid));',
      '  if (!fs.existsSync(finish)) setInterval(() => {}, 500);',
      '}, 40);'
    ].join('\n'));
    ctx.config.executors['tier1-cli'] = { kind: 'codex', executable: process.execPath, prefix_args: [mock] };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');

    const readPack = () => readJsonSafe(ctx.paths.statePath).packs.W7;
    for (const stopCoordinator of [false, true]) {
      fs.rmSync(marker, { force: true });
      const args = stopCoordinator ? ['--resume'] : [];
      running = promisify(execFile)(process.execPath, [CLI_PATH, 'dispatch', '--timeout', '20', ...args], {
        cwd: repoDir, encoding: 'utf8', env: { ...process.env, GROW_LOOP_STATE_DIR: '' }
      });
      running.catch(() => {});
      for (let i = 0; i < 200; i++) {
        if (fs.existsSync(marker) && readPack().inflight_run?.pid === running.child.pid &&
            readPack().inflight_run?.session_id === session) break;
        await delay(25);
      }
      adapterPid = Number(fs.readFileSync(marker, 'utf8'));
      const inflight = cli('status').packs[0].inflight_run;
      assert.equal(inflight.pid, running.child.pid);
      assert.equal(inflight.session_id, session);
      assert.equal(inflight.stage, 'implement');
      assert.equal(inflight.instance, 'tier1-cli');
      assert.ok(Number.isFinite(Date.parse(inflight.started_at)));
      assert.ok(fs.existsSync(inflight.run_dir));
      assert.equal(readPack().last_session_id, session);

      if (stopCoordinator) running.child.kill('SIGKILL');
      process.kill(adapterPid, 'SIGKILL');
      adapterPid = null;
      if (stopCoordinator) {
        await assert.rejects(running);
        assert.deepEqual(readPack().inflight_run, inflight);
      } else {
        const interrupted = JSON.parse((await running).stdout);
        assert.equal(interrupted.result.status, 'interrupted');
        assert.equal(readPack().tier1_repairs, 0);
        assert.equal(readPack().inflight_run, null);
      }
      assert.equal(readPack().last_session_id, session);
    }
    fs.writeFileSync(finish, 'finish');
    const resumed = cli('dispatch', '--resume');
    assert.equal(resumed.transition.outcome, 'ready_for_verify');
    assert.equal(resumed.result.session_id, session);
    assert.equal(readPack().inflight_run, null);
    const starts = readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'dispatch_started');
    assert.deepEqual(starts.map(({ resumed_session }) => resumed_session), [null, session, session]);
  } finally {
    if (running?.child.exitCode === null && !running.child.signalCode) running.child.kill('SIGKILL');
    if (adapterPid) {
      try { process.kill(adapterPid, 'SIGKILL'); } catch {}
    }
    await running?.catch(() => {});
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('self dispatch records implementation time, refuses a self review, and commit checks flag a fixture screenshot', () => {
  const root = makeTempDir('grow-loop-w7-artifacts-');
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'loop');
  const paths = getStatePaths(stateDir);
  const cli = (...args) => runCli([...args, '--state-dir', stateDir], repoDir);
  try {
    fs.mkdirSync(repoDir);
    fixtureGit(repoDir, 'init');
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'const value = 1;\n');
    fs.writeFileSync(path.join(repoDir, 'fixture-notes.md'), 'fixture baseline');
    fixtureCommit(repoDir, 'fixture baseline', 'app.js', 'fixture-notes.md');
    const manifestPath = path.join(root, 'manifest.json');
    const manifest = { packs: [
      { id: 'self-pack', scope_files: ['app.js'] },
      { id: 'external-pack', scope_files: ['next.js'], co_change_files: ['approved.log'] }
    ].map(startablePack) };
    writeJsonAtomic(manifestPath, manifest);
    cli('init', '--manifest', manifestPath);
    const cfg = readJsonSafe(paths.configPath);
    cfg.routing = { tier1: 'self', tier2: 'self', reviewer: 'self' };
    cfg.verification.commands = [shellQuote(process.execPath) + ' --check app.js'];
    writeJsonAtomic(paths.configPath, cfg);

    cli('next');
    assert.equal(cli('run-pack', '--pack', 'self-pack').action, 'HOST_REQUIRED');
    assert.equal(cli('run-pack', '--pack', 'external-pack').action, 'CHECK_STATUS');
    const preview = cli('dispatch', '--dry-run');
    const taskFile = preview.dry_run.task_file;
    assert.ok(fs.readFileSync(taskFile, 'utf8').includes(path.join(paths.artifactsDir, 'self-pack').replaceAll('\\', '/')));
    assert.ok(path.relative(repoDir, paths.artifactsDir).startsWith('..' + path.sep));
    const saved = () => readJsonSafe(paths.statePath).packs['self-pack'];
    assert.equal(saved().prepared_run.task_file, taskFile);
    assert.match(saved().prepared_run.fingerprint, /^[0-9a-f]{64}$/);
    const fixedTime = new Date('2001-01-01T00:00:00Z');
    fs.utimesSync(taskFile, fixedTime, fixedTime);
    const previewTime = fs.statSync(taskFile).mtimeMs;
    const impl = cli('dispatch');
    assert.equal(impl.run_id, preview.run_id);
    assert.equal(impl.run_dir, preview.run_dir);
    assert.equal(impl.result.task_file, taskFile);
    assert.equal(fs.statSync(taskFile).mtimeMs, previewTime);
    assert.deepEqual(fs.readdirSync(path.dirname(impl.run_dir)), [impl.run_id]);
    assert.deepEqual(fs.readdirSync(impl.run_dir).filter((name) => name.endsWith('.md')), ['task.md']);
    assert.equal(saved().prepared_run, null);
    assert.equal(saved().inflight_run.run_id, impl.run_id);
    assert.equal(impl.result.elapsed_seconds, null);
    fs.appendFileSync(path.join(repoDir, 'app.js'), 'const next = 2;\n');
    fs.appendFileSync(path.join(repoDir, 'fixture-notes.md'), '\nfixture implementation notes');
    const implementation = cli('record', 'implement', '--passed', '--executor-tool', 'host-codex', '--executor-model', 'fixture-model',
      '--executor-effort', 'high');
    assert.equal(implementation.outcome, 'ready_for_verify');
    assert.ok(implementation.stray_files_notice);
    assert.deepEqual(implementation.stray_files, [{ path: 'fixture-notes.md', status: ' M', artifact: true }]);
    const implResult = readJsonSafe(path.join(impl.run_dir, 'result.json'));
    assert.equal(implResult.status, 'completed');
    assert.equal(implResult.executor_tool, 'host-codex');
    assert.equal(implResult.executor_model, 'fixture-model');
    assert.equal(implResult.executor_effort, 'high');
    assert.ok(implResult.elapsed_seconds > 0);
    assert.equal(saved().inflight_run, null);
    assert.equal(cli('verify').passed, true);

    // The coordinator cannot review its own package: the review stops before anything runs.
    const refused = cli('dispatch', '--stage', 'review');
    assert.equal(refused.action, 'PAUSE_FOR_HUMAN');
    assert.equal(refused.gate.reason, 'REVIEWER_INVALID');
    assert.match(refused.question.body, /为什么停：审查员不能是总控自己（「self」）。/);
    assert.equal(saved().review_rounds, 0);
    const reviewerMock = path.join(root, 'reviewer.cjs');
    fs.writeFileSync(reviewerMock, [
      "if (process.argv.includes('--version')) { console.log('fixture-reviewer 1.0'); process.exit(0); }",
      `process.stdout.write(${JSON.stringify(reviewMarkdown('pass', []))});`
    ].join('\n'));
    cfg.executors.reviewer = { kind: 'custom-cmd', executable: process.execPath, args: [reviewerMock], model: 'review-model', pass_stdin: false };
    cfg.routing.reviewer = 'reviewer';
    writeJsonAtomic(paths.configPath, cfg);
    // The new reviewer adds a choice, so the question is read again before answering.
    const refreshed = cli('status', '--format', 'shell').question;
    assert.ok(refreshed.options.some(({ label }) => label === '改用 reviewer 并重新执行'));
    cli('answer', '--question', refreshed.id, '--option', 'retry');
    const reviewPreview = cli('dispatch', '--stage', 'review', '--dry-run');
    manifest.packs[0].preserve_behaviors = ['保留原有输出'];
    writeJsonAtomic(paths.manifestPath, manifest);
    cli('manifest-ack', '--reason', '补录审查要核对的既有行为');
    const review = cli('dispatch', '--stage', 'review');
    assert.equal(review.run_id, reviewPreview.run_id);
    assert.equal(review.transition.outcome, 'review_passed');
    assert.match(fs.readFileSync(path.join(review.run_dir, 'task.md'), 'utf8'), /保留原有输出/);
    const reviewResult = readJsonSafe(path.join(review.run_dir, 'result.json'));
    assert.ok(reviewResult.elapsed_seconds > 0);
    assert.equal(saved().inflight_run, null);
    const events = readEvents(paths.eventsPath);
    assert.ok(events.some((event) => event.type === 'implement_completed' && event.executor_tool === 'host-codex' &&
      event.executor_model === 'fixture-model' && event.executor_effort === 'high' && event.run_id === impl.run_id));
    assert.ok(events.some((event) => event.type === 'review_recorded' && event.reviewer === 'reviewer' &&
      event.reviewer_model === 'review-model' && event.run_id === review.run_id));
    assert.equal(cli('next').action, 'COMMIT');
    fixtureCommit(repoDir, 'fixture self implementation', 'app.js');
    assert.equal(cli('record', 'commit', '--from-git').outcome, 'committed');
    const md = fs.readFileSync(cli('evidence').path, 'utf8');
    const seconds = (implResult.elapsed_seconds + reviewResult.elapsed_seconds).toFixed(2);
    assert.ok(md.includes('self · host-codex / fixture-model'));
    assert.ok(md.includes('| **self-pack** | 3 (dry-run: 2) | ' + seconds + ' |'));

    const mock = path.join(root, 'external-executor.cjs');
    const providedTask = path.join(root, 'provided-task.md');
    fs.writeFileSync(providedTask, 'fixture supplied task');
    fs.writeFileSync(mock, [
      "const fs = require('node:fs');",
      'if (process.argv.includes("--version")) { console.log("fixture-codex 1.0"); process.exit(0); }',
      'if (fs.readFileSync(0, "utf8") !== "fixture supplied task") process.exit(5);',
      'fs.writeFileSync("next.js", "export const next = 3;");',
      'fs.writeFileSync("approved.log", "fixture scope");',
      'fs.writeFileSync("fixture screenshot.png", "fixture screenshot");',
      'fs.writeFileSync("fixture-notes.md", "fixture notes changed");',
      'fs.writeFileSync("other.txt", "fixture outside scope");'
    ].join('\n'));
    cfg.executors.external = { kind: 'codex', executable: process.execPath, prefix_args: [mock] };
    // This package uses Node to implement. The external report must come from a different program.
    const separate = path.join(root, 'external-review.cmd');
    fs.writeFileSync(separate, '', {mode:0o755});
    cfg.executors.reviewer = { kind: 'custom-cmd', executable: separate, model: 'review-model' };
    writeJsonAtomic(paths.configPath, cfg);
    cli('next');
    const { transition } = cli('dispatch', '--instance', 'external', '--task-file', providedTask);
    assert.equal(transition.outcome, 'paused_out_of_scope_change');
    assert.deepEqual(transition.gate.out_of_scope_files, [{ path: 'other.txt', status: '??' }]);
    assert.ok(transition.stray_files_notice);
    fs.unlinkSync(path.join(repoDir, 'other.txt'));
    assert.equal(cli('resume', '--action', 'revert').status, 'VERIFY');
    assert.equal(cli('verify').passed, true);
    cli(...reviewArgs('pass', [], 'reviewer'));
    const next = cli('next');
    assert.equal(next.action, 'COMMIT');
    assert.deepEqual(next.stray_files, [
      { path: 'fixture-notes.md', status: ' M', artifact: true },
      { path: 'fixture screenshot.png', status: '??', artifact: true }
    ]);
    assert.ok(next.stray_files_notice);
    assert.equal(next.artifacts_dir, path.join(paths.artifactsDir, 'external-pack'));
    fixtureCommit(repoDir, 'fixture commit containing a screenshot', 'next.js', 'approved.log', 'fixture screenshot.png');
    const recorded = cli('record', 'commit', '--from-git');
    assert.equal(recorded.outcome, 'committed');
    assert.deepEqual(recorded.stray_files, [{ path: 'fixture screenshot.png', status: 'committed', artifact: true }]);
    assert.ok(recorded.stray_files_notice);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('record external clears a pending handoff stop and lets a dependent package start', () => {
  const { repoDir, ctx } = setupCtx([
    { id: 'W10', risk: 'low', tags: ['ops'], handoff: { source: 'fixture', needs: ['scope_files'] }, co_change_files: ['src'] },
    { id: 'W11', depends_on: ['W10'], scope_files: ['src/replay.mjs'] }
  ], { redaction: { extra_patterns: ['fixture-private-marker'] } });
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const record = ['record', 'external', '--pack', 'W10'];
  try {
    fs.mkdirSync(path.join(repoDir, 'src'));
    delete ctx.state.packs.W11.completed_externally; // State created before this field was added.
    saveState(ctx.stateDir, ctx.state);
    const stop = cli('next');
    assert.equal(stop.action, 'NEEDS_FILL');
    assert.deepEqual(stop.needs, ['scope_files']);
    assert.ok(stop.warnings.includes('范围里的「src」是目录，请列出具体文件。'));

    assert.match(fail('record', 'external', '--note', '已完成').stderr, /non-empty --pack/);
    assert.match(fail(...record).stderr, /non-empty --note/);
    assert.match(fail(...record, '--note', '  ').stderr, /non-empty --note/);
    assert.equal(cli('status', '--format', 'shell').question.kind, 'NEEDS_FILL');

    const result = cli(...record, '--note', '  回放已完成 | fixture-private-marker  ');
    const { at } = result.completed_externally;
    const completion = { at, note: '回放已完成 | [REDACTED:INTERNAL]' };
    assert.deepEqual(result, {
      outcome: 'completed_externally', pack_id: 'W10', completed_externally: completion,
      next_pack_id: 'W11', loop_status: 'RUNNING'
    });
    assert.equal(new Date(at).toISOString(), at);
    const saved = readJsonSafe(ctx.paths.statePath).packs.W10;
    assert.equal(saved.completed_at, at);
    assert.deepEqual(saved.completed_externally, completion);
    assert.deepEqual(readEvents(ctx.paths.eventsPath), [
      { type: 'pack_completed_externally', pack_id: 'W10', ts: at, note: completion.note }
    ]);

    const shell = cli('status', '--format', 'shell');
    assert.equal(shell.schema, 'grow-loop.status/1');
    assert.equal(shell.active_pack_id, 'W11');
    assert.equal(shell.question, null);
    for (const status of [shell, cli('status')]) {
      assert.equal(status.packs[0].status, 'COMMITTED');
      assert.equal(status.packs[0].commit, null);
      assert.deepEqual(status.packs[0].completed_externally, completion);
      assert.equal(status.packs[1].completed_externally, null);
    }
    const next = cli('next');
    assert.equal(next.action, 'IMPLEMENT');
    assert.equal(next.pack_id, 'W11');

    const evidence = cli('evidence');
    const markdown = fs.readFileSync(evidence.path, 'utf8');
    assert.ok(markdown.includes('在 loop 外完成（回放已完成 \\| [REDACTED:INTERNAL]）'));
    assert.deepEqual(evidence.scanHits, []);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('record external clears an external-effect gate and completes the final package after dispatch stops', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W12', external_effects: ['Publish the fixture'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const record = ['record', 'external', '--pack', 'W12', '--note', '上线已完成'];
  try {
    assert.equal(cli('next').gate.reason, ALLOWED_GATE_REASONS.EXTERNAL_EFFECT);
    const state = readJsonSafe(ctx.paths.statePath);
    const pack = state.packs.W12;
    pack.inflight_run = { kind: 'custom-cmd', pid: process.pid, stage: 'implement' };
    saveState(ctx.stateDir, state);
    assert.match(runCliFailure(record, repoDir).stderr, /active dispatch/);
    pack.inflight_run = { kind: 'self', stage: 'implement' };
    saveState(ctx.stateDir, state);
    assert.match(runCliFailure(record, repoDir).stderr, /active dispatch/);
    assert.equal(cli('status', '--format', 'shell').question.kind, 'EXTERNAL_EFFECT');

    pack.inflight_run = null;
    saveState(ctx.stateDir, state);
    const result = cli(...record);
    assert.equal(result.next_pack_id, null);
    assert.equal(result.loop_status, 'COMPLETED');
    const status = cli('status', '--format', 'shell');
    assert.equal(status.now.phase, 'COMPLETED');
    assert.equal(status.active_pack_id, null);
    assert.equal(status.question, null);
    assert.equal(status.packs[0].gate, null);
    assert.equal(status.packs[0].completed_externally.note, '上线已完成');
    assert.match(runCliFailure(record, repoDir).stderr, /already committed/);
    assert.equal(readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'pack_completed_externally').length, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('record external rejects packages already in an implementation, verification, review or commit phase', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A' }]);
  try {
    for (const status of ['IMPLEMENT', 'VERIFY', 'REVIEW', 'READY_TO_COMMIT']) {
      ctx.state.packs.A.status = status;
      saveState(ctx.stateDir, ctx.state);
      const result = runCliFailure(['record', 'external', '--pack', 'A', '--note', '已完成'], repoDir);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(`Pack A is in ${status}.`));
      assert.match(result.stderr, /grow-loop record commit --from-git/);
      assert.match(result.stderr, /grow-loop resume/);
      assert.equal(readJsonSafe(ctx.paths.statePath).packs.A.status, status);
    }
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Git checkpoints use globs for stray files and pause for external changes within scope', () => {
  const { repoDir } = setupCtx([{ id: 'A', scope_files: ['src/*.mjs', 'tests/**'] }], {
    verification: { commands: [shellQuote(process.execPath) + ' --check tests/x.test.mjs'] }
  });
  const cli = (...args) => runCli(args, repoDir);
  const write = (file, content = '') => fs.writeFileSync(path.join(repoDir, file), content);
  try {
    fixtureGit(repoDir, 'init', '-b', 'fixture-branch');
    ensureGitignoreEntry(repoDir, resolveStateDir(repoDir));
    fs.mkdirSync(path.join(repoDir, 'tests'));
    fs.mkdirSync(path.join(repoDir, 'src', 'sub'), { recursive: true });
    write('tests/x.test.mjs');
    fixtureCommit(repoDir, 'fixture baseline', '.gitignore', 'tests/x.test.mjs');
    assert.equal(cli('next').action, 'IMPLEMENT');
    cli('record', 'implement', '--passed');
    assert.equal(cli('verify').passed, true);
    cli(...reviewArgs('pass'));

    write('src/a.mjs');
    write('src/sub/b.mjs');
    const next = cli('next');
    assert.equal(next.action, 'PAUSE_FOR_HUMAN');
    assert.equal(next.gate.reason, 'OUT_OF_SCOPE_CHANGE');
    assert.equal(next.gate.resume_status, 'READY_TO_COMMIT');
    assert.deepEqual(next.gate.out_of_scope_files, [{ path: 'src/sub/b.mjs', status: '??' }]);
    fs.unlinkSync(path.join(repoDir, 'src/sub/b.mjs'));
    assert.equal(cli('answer', '--question', next.question.id, '--option', 'revert').status, 'READY_TO_COMMIT');
    assert.equal(cli('next').action, 'COMMIT');

    write('tests/x.test.mjs', 'export const changed = true;\n');
    const sha = fixtureCommit(repoDir, 'fixture external test change', 'tests/x.test.mjs');
    const paused = cli('next');
    assert.equal(paused.action, 'PAUSE_FOR_HUMAN');
    assert.equal(paused.gate.reason, 'EXTERNAL_COMMIT');
    assert.deepEqual(paused.gate.conflicting_files, ['tests/x.test.mjs']);
    assert.deepEqual(paused.gate.external_commits, [{ sha, files: ['tests/x.test.mjs'] }]);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('out-of-scope changes are measured from startup and expand requires a recorded decision', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['app.mjs'], co_change_files: ['companion.mjs'] }]);
  try {
    const cli = (...args) => runCli(args, repoDir);
    const fail = (...args) => runCliFailure(args, repoDir);
    const write = (file, content = 'fixture change') => fs.writeFileSync(path.join(repoDir, file), content);
    const remove = (file) => fs.unlinkSync(path.join(repoDir, file));
    const saved = () => readJsonSafe(ctx.paths.statePath).packs.A;

    fixtureGit(repoDir, 'init');
    const tracked = ['已有改动.mjs', 'changed later.mjs', 'deleted before.mjs', 'deleted later.mjs'];
    for (const file of tracked) write(file, 'fixture baseline');
    const base = fixtureCommit(repoDir, 'fixture baseline', ...tracked);
    write('已有改动.mjs');
    write('changed later.mjs');
    write('untracked before.mjs');
    remove('deleted before.mjs');

    assert.equal(cli('next').action, 'IMPLEMENT');
    const snapshot = saved().start_worktree;
    for (const file of ['已有改动.mjs', 'changed later.mjs', 'untracked before.mjs']) {
      assert.equal(snapshot[file], fixtureGit(repoDir, 'hash-object', '--no-filters', '--', file));
    }
    assert.equal(snapshot['deleted before.mjs'], null);
    write('changed later.mjs', 'fixture second change');
    write('extra[ab].mjs');
    write('companion.mjs');
    write('.loop/unignored-state.mjs');
    remove('deleted later.mjs');

    const paused = cli('record', 'implement', '--passed');
    assert.equal(paused.outcome, 'paused_out_of_scope_change');
    assert.equal(paused.gate.resume_status, 'VERIFY');
    const files = [
      { path: 'changed later.mjs', status: ' M' },
      { path: 'deleted later.mjs', status: ' D' },
      { path: 'extra[ab].mjs', status: '??' }
    ];
    assert.deepEqual(paused.gate.out_of_scope_files, files);
    const { status, tier1_repairs, tier2_repairs, last_verify } = saved();
    assert.deepEqual([status, tier1_repairs, tier2_repairs, last_verify], ['PAUSED_FOR_HUMAN', 0, 0, null]);
    assert.equal(fs.existsSync(path.join(ctx.state.repo_dir, 'loop-lessons')), false);
    assert.deepEqual(readEvents(ctx.paths.eventsPath).find(({ type }) => type === 'out_of_scope_detected').files, files);
    assert.deepEqual(cli('status', '--format', 'shell').question, paused.question);
    assert.equal(paused.question.kind, 'OUT_OF_SCOPE_CHANGE');
    assert.match(paused.question.body, /changed later\.mjs（修改）/);
    assert.match(paused.question.body, /deleted later\.mjs（删除）/);
    assert.match(paused.question.body, /extra\[ab\]\.mjs（新增（未跟踪））/);
    assert.deepEqual(paused.question.options.map(({ id, needs_text }) => [id, needs_text]),
      [['expand', true], ['revert', false], ['ignore', true], ['abort', false]]);
    assert.equal(cli('verify').question.id, paused.question.id);
    assert.equal(cli('dispatch', '--dry-run').question.id, paused.question.id);
    assert.equal(cli('record', 'verify', '--passed').question.id, paused.question.id);
    assert.match(fail('record', 'implement', '--passed').stderr, /OUT_OF_SCOPE_CHANGE/);
    assert.match(fail('record', 'external', '--pack', 'A', '--note', '已完成').stderr, /OUT_OF_SCOPE_CHANGE/);
    assert.match(fail('resume', '--action', 'approve').stderr, /OUT_OF_SCOPE_CHANGE/);
    assert.match(fail('resume', '--action', 'expand', '--decision', '   ').stderr, /非空的 --decision/);
    const answer = ['answer', '--question', paused.question.id, '--option', 'expand'];
    assert.match(fail(...answer).stderr, /非空的 --text/);
    const decision = '  同意把修正涉及的三个文件加入本包。\n保持测试范围。  ';
    assert.equal(cli(...answer, '--text', decision).status, 'VERIFY');
    const approved = files.map(({ path: file }) => file);
    const { manifest } = loadWorkspace(repoDir);
    assert.deepEqual(manifest.packs[0].scope_files, ['app.mjs', ...approved]);
    assert.deepEqual(saved().approved_out_of_scope, approved);
    assert.equal(saved().decisions.at(-1).decision, decision);
    const scopeEvent = readEvents(ctx.paths.eventsPath).find(({ source }) => source === 'pack_scope');
    assert.equal(scopeEvent.reason, decision.trim());
    assert.deepEqual(scopeEvent.details.added_files, approved);
    assert.equal(cli('next').action, 'VERIFY');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('pass'));
    assert.equal(cli('next').action, 'COMMIT');

    write('extraa.mjs'); // The approved literal path contains brackets and must not grant this match.
    const bad = fixtureCommit(repoDir, 'fixture with unapproved file', ':(literal)extra[ab].mjs', 'extraa.mjs');
    const stateBefore = readJsonSafe(ctx.paths.statePath);
    for (const args of [['--from-git'], ['--sha', bad]]) {
      const rejected = fail('record', 'commit', ...args);
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /- extraa\.mjs/);
      assert.match(rejected.stderr, /撤出提交后重新提交再登记.*需要人先同意扩范围/);
    }
    assert.deepEqual(readJsonSafe(ctx.paths.statePath), stateBefore);
    assert.equal(readEvents(ctx.paths.eventsPath).some(({ type }) => type === 'pack_committed'), false);

    fixtureGit(repoDir, 'reset', '--mixed', base);
    const reloaded = loadWorkspace(repoDir);
    writeManifestWithReason(reloaded, { ...manifest, packs: [{ ...manifest.packs[0], scope_files: ['app.mjs'] }] },
      '保留这次关口逐文件批准的记录', 'internal_test');
    const good = fixtureCommit(repoDir, 'fixture containing approved files only', ':(literal)extra[ab].mjs', 'deleted later.mjs');
    assert.equal(cli('record', 'commit', '--from-git').outcome, 'committed');
    assert.equal(saved().commit.sha, good);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('ignoring out-of-scope changes updates the snapshot without approving files for commit', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['app.mjs'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const write = (file, content) => fs.writeFileSync(path.join(repoDir, file), content);
  const saved = () => readJsonSafe(ctx.paths.statePath).packs.A;
  const events = () => readEvents(ctx.paths.eventsPath);
  try {
    fixtureGit(repoDir, 'init');
    for (const file of ['app.mjs', 'personal.mjs', 'removed.mjs']) write(file, 'fixture baseline');
    fixtureCommit(repoDir, 'fixture baseline', 'app.mjs', 'personal.mjs', 'removed.mjs');
    assert.equal(cli('next').action, 'IMPLEMENT');
    write('app.mjs', 'fixture package change');
    write('personal.mjs', 'fixture outside change');
    fs.unlinkSync(path.join(repoDir, 'removed.mjs'));

    const paused = cli('record', 'implement', '--passed');
    assert.equal(paused.gate.resume_status, 'VERIFY');
    const option = paused.question.options.find(({ id }) => id === 'ignore');
    assert.equal(option.label, '这些不是本包改的，放行');
    assert.equal(option.needs_text, true);
    const answer = ['answer', '--question', paused.question.id, '--option', 'ignore'];
    const before = saved();
    assert.match(fail(...answer).stderr, /非空的 --text/);
    assert.match(fail('resume', '--action', 'ignore').stderr, /非空的 --decision/);
    assert.match(fail('resume', '--action', 'ignore', '--decision', '   ').stderr, /非空的 --decision/);

    const decision = '  这些是我在执行期间手动改的。\n请保留这些文件。  ';
    const gitDir = path.join(repoDir, '.git');
    const unavailableGitDir = path.join(repoDir, '.git-unavailable');
    fs.renameSync(gitDir, unavailableGitDir);
    try {
      assert.match(fail(...answer, '--text', decision).stderr, /无法读取当前工作区内容/);
    } finally {
      fs.renameSync(unavailableGitDir, gitDir);
    }
    assert.deepEqual(saved(), before);
    assert.equal(events().some(({ type, action }) => type === 'gate_resumed' && action === 'ignore'), false);

    write('personal.mjs', 'fixture outside change updated while paused');
    assert.equal(cli(...answer, '--text', decision).status, 'VERIFY');
    const resumed = saved();
    assert.deepEqual(resumed.start_worktree, {
      ...before.start_worktree,
      'personal.mjs': fixtureGit(repoDir, 'hash-object', 'personal.mjs'),
      'removed.mjs': null
    });
    assert.equal(resumed.gate, null);
    assert.deepEqual(resumed.approved_out_of_scope, before.approved_out_of_scope);
    assert.deepEqual(loadWorkspace(repoDir).manifest.packs[0].scope_files, ['app.mjs']);
    assert.equal(resumed.decisions.at(-1).action, 'ignore');
    assert.equal(resumed.decisions.at(-1).decision, decision);
    const event = events().find(({ type, action }) => type === 'gate_resumed' && action === 'ignore');
    assert.equal(event.decision, decision);
    assert.equal(event.gate_reason, 'OUT_OF_SCOPE_CHANGE');

    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('pass'));
    assert.equal(cli('next').action, 'COMMIT');
    write('personal.mjs', 'fixture outside change after ignore');
    const pausedAgain = cli('next');
    assert.equal(pausedAgain.gate.resume_status, 'READY_TO_COMMIT');
    assert.deepEqual(pausedAgain.gate.out_of_scope_files, [{ path: 'personal.mjs', status: ' M' }]);

    write('late.mjs', 'fixture change after the gate was opened');
    fixtureGit(repoDir, 'add', '--', 'late.mjs');
    const pending = cli('resume', '--action', 'ignore', '--decision', '这次仍然是我手动修改的。');
    assert.equal(pending.outcome, 'paused_out_of_scope_change');
    assert.equal(pending.gate.resume_status, 'READY_TO_COMMIT');
    assert.deepEqual(pending.gate.out_of_scope_files, [{ path: 'late.mjs', status: 'A ' }]);
    assert.match(pending.question.body, /late\.mjs（新增）/);
    fixtureGit(repoDir, 'rm', '-f', '--', 'late.mjs');
    assert.equal(cli('resume', '--action', 'revert').status, 'READY_TO_COMMIT');

    fixtureCommit(repoDir, 'fixture commit with ignored file', 'app.mjs', 'personal.mjs');
    const rejected = fail('record', 'commit', '--from-git');
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /本次提交包含未批准的范围外文件。\s+- personal\.mjs/);
    assert.equal(saved().status, 'READY_TO_COMMIT');
    assert.equal(saved().commit, null);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('executor approval pauses for out-of-scope changes and revert rechecks the worktree', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['app.mjs'] }]);
  try {
    const cli = (...args) => runCli(args, repoDir);
    fixtureGit(repoDir, 'init');
    fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'fixture baseline');
    fixtureCommit(repoDir, 'fixture baseline', 'app.mjs');
    cli('next');
    const stray = path.join(repoDir, 'unexpected.mjs');
    fs.writeFileSync(stray, 'fixture outside scope');

    const executor = cli('record', 'implement', '--blocked', '需要确认现有改动');
    assert.equal(executor.question.kind, 'EXECUTOR_BLOCKED');
    const paused = cli('answer', '--question', executor.question.id, '--option', 'approve');
    assert.equal(paused.question.kind, 'OUT_OF_SCOPE_CHANGE');
    assert.equal(paused.gate.resume_status, 'VERIFY');
    const revert = runCliFailure(['resume', '--action', 'revert'], repoDir);
    assert.equal(revert.status, 1);
    assert.match(revert.stderr, /仍有范围外的改动.*unexpected\.mjs/);
    assert.deepEqual(cli('status', '--format', 'shell').question, paused.question);
    assert.equal(readEvents(ctx.paths.eventsPath).some(({ type, action }) => type === 'gate_resumed' && action === 'revert'), false);

    fs.unlinkSync(stray);
    assert.equal(cli('resume', '--action', 'revert').status, 'VERIFY');
    assert.equal(cli('status', '--format', 'shell').question, null);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('an existing out-of-scope gate can be answered with its original actions', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['app.mjs'] }]);
  const cli = (...args) => runCli(args, repoDir);
  try {
    fixtureGit(repoDir, 'init');
    fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'fixture baseline');
    fixtureCommit(repoDir, 'fixture baseline', 'app.mjs');
    cli('next');
    const stray = path.join(repoDir, 'unexpected.mjs');
    fs.writeFileSync(stray, 'fixture outside scope');
    cli('record', 'implement', '--passed');
    const state = readJsonSafe(ctx.paths.statePath);
    const gate = state.packs.A.gate;
    gate.summary = '发现本包范围外的改动。请决定扩大范围、撤掉改动或终止流程。';
    gate.allowed_resume_actions = ['expand', 'revert', 'abort'];
    gate.out_of_scope_files.push({ path: 'conflicted.mjs', status: 'UD' }, { path: 'type-changed.mjs', status: ' T' });
    saveState(ctx.stateDir, state);

    const { question } = cli('status', '--format', 'shell');
    assert.deepEqual(question.options.map(({ id }) => id), gate.allowed_resume_actions);
    assert.match(question.body, /conflicted\.mjs（冲突）/);
    assert.match(question.body, /type-changed\.mjs（ T）/);
    const denied = runCliFailure(['resume', '--action', 'ignore', '--decision', '这些是我改的。'], repoDir);
    assert.match(denied.stderr, /OUT_OF_SCOPE_CHANGE/);
    assert.deepEqual(readJsonSafe(ctx.paths.statePath).packs.A.gate, gate);

    const another = path.join(repoDir, 'another.mjs');
    fs.writeFileSync(another, 'fixture second outside change');
    const retry = runCliFailure(['answer', '--question', question.id, '--option', 'revert'], repoDir);
    assert.match(retry.stderr, /仍有范围外的改动.*another\.mjs/);
    const refreshed = cli('next');
    assert.deepEqual(refreshed.gate.allowed_resume_actions, gate.allowed_resume_actions);
    assert.equal(refreshed.gate.summary, gate.summary);
    assert.notEqual(refreshed.question.id, question.id);
    fs.unlinkSync(stray);
    fs.unlinkSync(another);
    assert.equal(cli('answer', '--question', refreshed.question.id, '--option', 'revert').status, 'VERIFY');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('out-of-scope checks handle unavailable Git and legacy baselines', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['app.mjs'] }]);
  try {
    const cli = (...args) => runCli(args, repoDir);
    cli('next');
    const state = readJsonSafe(ctx.paths.statePath);
    assert.equal(state.packs.A.start_worktree, null);
    delete state.packs.A.start_worktree;
    saveState(ctx.stateDir, state);
    const implementation = cli('record', 'implement', '--passed');
    assert.equal(implementation.status, 'VERIFY');
    assert.match(implementation.worktree_notice, /开工时没记到工作区快照/);
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('pass'));
    const skipped = cli('next');
    assert.equal(skipped.action, 'COMMIT');
    assert.equal(skipped.git_watch.status, 'skipped');

    fixtureGit(repoDir, 'init');
    fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'fixture baseline');
    const base = fixtureCommit(repoDir, 'fixture baseline', 'app.mjs');
    const other = path.join(repoDir, 'unexpected.mjs');
    fs.writeFileSync(other, 'fixture preexisting change');
    assert.equal(cli('next').action, 'COMMIT');
    const backfilled = readJsonSafe(ctx.paths.statePath);
    assert.equal(backfilled.packs.A.base_commit, base);
    assert.equal(backfilled.packs.A.start_worktree['unexpected.mjs'], fixtureGit(repoDir, 'hash-object', 'unexpected.mjs'));

    backfilled.packs.A.start_worktree = null;
    saveState(ctx.stateDir, backfilled);
    const fallback = cli('next');
    assert.equal(fallback.gate.reason, 'OUT_OF_SCOPE_CHANGE');
    assert.deepEqual(fallback.gate.out_of_scope_files, [{ path: 'unexpected.mjs', status: '??' }]);
    assert.match(fallback.question.body, /越界检查只按本包范围判断/);
    assert.ok(fallback.question.body.includes('这些文件里可能有开工前就改过的，不是本包改的请选「这些不是本包改的，放行」'));
    assert.equal(cli('resume', '--action', 'ignore', '--decision', '这是开工前就有的改动。').status, 'READY_TO_COMMIT');
    assert.deepEqual(readJsonSafe(ctx.paths.statePath).packs.A.start_worktree, {
      'unexpected.mjs': fixtureGit(repoDir, 'hash-object', 'unexpected.mjs')
    });
    fs.writeFileSync(other, 'fixture change after ignore');
    assert.equal(cli('next').gate.reason, 'OUT_OF_SCOPE_CHANGE');
    assert.equal(cli('resume', '--action', 'abort').outcome, 'aborted');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Git checkpoints warn once for unrelated commits and gate current and completed pack changes', () => {
  const { repoDir, ctx } = setupCtx([
    { id: 'A', scope_files: ['done[ab].js'] },
    { id: 'B', scope_files: ['active.js'], co_change_files: ['companion.js'] },
    { id: 'EXTERNAL', scope_files: ['donea.js'] }
  ], { verification: { commands: [shellQuote(process.execPath) + ' --check active.js'] } });
  const cli = (...args) => runCli(args, repoDir);
  const write = (file, content) => fs.writeFileSync(path.join(repoDir, file), content);
  const saved = () => readJsonSafe(ctx.paths.statePath).packs.B;
  try {
    fixtureGit(repoDir, 'init', '-b', 'fixture-branch');
    for (const file of ['done[ab].js', 'active.js', 'companion.js']) write(file, 'let value = 1;\n');
    fixtureCommit(repoDir, 'fixture baseline', 'done[ab].js', 'active.js', 'companion.js');
    cli('record', 'external', '--pack', 'EXTERNAL', '--note', 'Completed outside the test loop');
    cli('next');
    write('done[ab].js', 'let value = 2;\n');
    const completed = fixtureCommit(repoDir, 'fixture pack A implementation', 'done[ab].js');
    cli('record', 'commit', '--from-git');
    assert.match(runCliFailure(['record', 'external', '--pack', 'A', '--note', 'Already recorded'], repoDir).stderr, /already committed/);
    cli('next');
    assert.equal(saved().base_commit, completed);
    assert.equal(saved().base_branch, 'fixture-branch');
    cli('record', 'implement', '--passed');

    write('donea.js', 'let other = 1;\n');
    const unrelated = fixtureCommit(repoDir, 'fixture external unrelated', 'donea.js');
    const verified = cli('verify');
    assert.equal(verified.passed, true);
    assert.deepEqual(verified.git_watch.commits, [{ sha: unrelated, files: ['donea.js'] }]);
    assert.equal(cli('dispatch', '--stage', 'review', '--dry-run').git_watch, undefined);

    write('active.js', 'let value = 3;\n');
    const scoped = fixtureCommit(repoDir, 'fixture external active overlap', 'active.js');
    const reviewGate = cli('dispatch', '--stage', 'review');
    assert.equal(reviewGate.action, 'PAUSE_FOR_HUMAN');
    assert.equal(reviewGate.gate.reason, 'EXTERNAL_COMMIT');
    assert.deepEqual(reviewGate.gate.conflicting_files, ['active.js']);
    assert.ok(reviewGate.gate.external_commits.some(({ sha }) => sha === scoped));
    assert.deepEqual(reviewGate.gate.allowed_resume_actions, ['approve', 'abort']);
    assert.ok(reviewGate.question.body.includes(scoped) && reviewGate.question.body.includes('active.js'));
    assert.deepEqual(reviewGate.question, cli('status', '--format', 'shell').question);
    assert.equal(runCliFailure(['resume', '--action', 'commit'], repoDir).status, 1);
    const blockedRecord = cli('record', 'commit', '--sha', scoped);
    assert.equal(blockedRecord.action, 'PAUSE_FOR_HUMAN');
    assert.deepEqual(blockedRecord.question, reviewGate.question);
    const decision = '  对照过当前文件，允许从此处继续。\n已核对外部提交。  ';
    const answer = ['answer', '--question', reviewGate.question.id, '--option', 'approve'];
    assert.match(runCliFailure(answer, repoDir).stderr, /非空的 --text/);
    assert.equal(cli(...answer, '--text', decision).status, 'REVIEW');
    assert.equal(saved().base_commit, scoped);
    assert.equal(saved().resolved_gates.EXTERNAL_COMMIT.decision, decision);
    cli(...reviewArgs('pass'));

    write('done[ab].js', 'let value = 4;\n');
    const later = fixtureCommit(repoDir, 'fixture external completed overlap', 'done[ab].js');
    const commitGate = cli('next');
    assert.equal(commitGate.action, 'PAUSE_FOR_HUMAN');
    assert.deepEqual(commitGate.gate.external_commits, [{ sha: later, files: ['done[ab].js'] }]);
    assert.deepEqual(commitGate.gate.conflicting_files, ['done[ab].js']);
    assert.equal(cli('resume', '--decision', '已核对完成包的改动，继续').status, 'READY_TO_COMMIT');
    assert.equal(cli('next').action, 'COMMIT');

    write('companion.js', 'let value = 5;\n');
    const companion = fixtureCommit(repoDir, 'fixture external companion overlap', 'companion.js');
    write('active.js', 'let value = 6;\n');
    const own = fixtureCommit(repoDir, 'fixture pack B implementation', 'active.js');
    const recordGate = cli('record', 'commit', '--from-git');
    assert.equal(recordGate.action, 'PAUSE_FOR_HUMAN');
    assert.deepEqual(recordGate.gate.external_commits, [{ sha: companion, files: ['companion.js'] }]);
    assert.deepEqual(recordGate.gate.conflicting_files, ['companion.js']);
    assert.equal(cli('resume', '--decision', '批准此 HEAD，保留本包提交').base_commit, own);
    assert.equal(cli('record', 'commit', '--from-git').outcome, 'committed');
    assert.equal(saved().commit.sha, own);
    const shell = cli('status', '--format', 'shell');
    assert.equal(shell.now.waiting_for, 'none');
    assert.equal(shell.now.next_command, null);
    assert.equal(shell.packs[1].commit, own);
    assert.equal(shell.packs[2].commit, null);
    const notices = readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'external_commits_noticed');
    assert.deepEqual(notices.map(({ commits }) => commits), [[{ sha: unrelated, files: ['donea.js'] }]]);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('codex resume keeps --cd/--sandbox before the resume subcommand', () => {
  const cfg = { executable: 'codex', model: 'm', reasoning_effort: 'high' };
  const { args } = codexAdapter.buildArgs(cfg, { repoDir: '/repo', runDir: '/run', readOnly: false, resumeSessionId: 'abc' });
  const at = args.indexOf('resume');
  assert.ok(at > 0);
  assert.equal(args[at + 1], 'abc');
  assert.ok(args.indexOf('--cd') < at && args.indexOf('--sandbox') < at);
  assert.equal(args.at(-1), '-');
  const fresh = codexAdapter.buildArgs(cfg, { repoDir: '/repo', runDir: '/run', readOnly: true }).args;
  assert.equal(fresh.includes('resume'), false);
  assert.equal(fresh[fresh.indexOf('--sandbox') + 1], 'read-only');
  const tuned = { ...cfg, kind: 'codex', reasoning_effort_by_stage: { recheck: 'medium' } };
  assert.equal(executorForPhase(tuned, 'recheck', 'low').reasoning_effort, 'medium');
  assert.equal(executorForPhase(tuned, 'recheck', 'high').reasoning_effort, 'high');
  tuned.reasoning_effort_by_stage.high_risk = 'xhigh';
  assert.equal(executorForPhase(tuned, 'recheck', 'high').reasoning_effort, 'xhigh');
});

test('readGitPosition and readGitHeadCommit match branch, detached HEAD, and unborn repo', () => {
  const repoDir = makeTempDir('grow-loop-git-fast-');
  try {
    fixtureGit(repoDir, 'init');
    assert.equal(readGitPosition(repoDir), null);
    assert.equal(readGitHeadCommit(repoDir), null);

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hello\nworld\n', 'utf8');
    const sha = fixtureCommit(repoDir, 'initial commit', 'a.txt');
    const pos = readGitPosition(repoDir);
    assert.equal(pos?.head, sha);
    assert.ok(typeof pos?.branch === 'string' && pos.branch.length > 0);

    const headCommit = readGitHeadCommit(repoDir);
    assert.deepEqual(headCommit, { sha, message: 'initial commit', files: 1, insertions: 2, deletions: 0 });

    fixtureGit(repoDir, 'checkout', '--detach', sha);
    assert.deepEqual(readGitPosition(repoDir), { head: sha, branch: null });
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('probeAllInstances probes executors concurrently while preserving configured order', async () => {
  const repoDir = makeTempDir('grow-loop-probe-par-');
  const stateDir = path.join(repoDir, '.loop');
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    const sleeper = path.join(repoDir, 'slow-probe.mjs');
    fs.writeFileSync(sleeper, 'setTimeout(() => console.log("v" + process.argv[2]), 180);\n', 'utf8');
    const started = Date.now();
    const report = await probeAllInstances({
      stateDir,
      state: { repo_dir: repoDir },
      config: {
        probe: { timeout_ms: 5000 },
        executors: {
          first: { kind: 'custom-cmd', executable: process.execPath, probe_args: [sleeper, '1'] },
          second: { kind: 'custom-cmd', executable: process.execPath, probe_args: [sleeper, '2'] },
          third: { kind: 'custom-cmd', executable: process.execPath, probe_args: [sleeper, '3'] },
          fourth: { kind: 'custom-cmd', executable: process.execPath, probe_args: [sleeper, '4'] }
        },
        code_intel: { tool: 'mock', executable: process.execPath, probe_args: [sleeper, '5'] }
      }
    });
    const elapsed = Date.now() - started;
    assert.deepEqual(report.instances.map((i) => i.instance_id), ['first', 'second', 'third', 'fourth']);
    assert.deepEqual(report.instances.map((i) => i.cli_version), ['v1', 'v2', 'v3', 'v4']);
    assert.equal(report.code_intel.available, true);
    assert.equal(report.code_intel.version, 'v5');
    // 5 serial 180ms probes would exceed 900ms; concurrent execution finishes well below that.
    assert.ok(elapsed < 750, `expected concurrent probes < 750ms, got ${elapsed}ms`);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('buildRedactor caches compiled regex sets and reuses defaultRedactor when empty', () => {
  assert.equal(buildRedactor(), buildRedactor([]));
  const a = buildRedactor(['corp-\\d+']);
  const b = buildRedactor(['corp-\\d+']);
  assert.equal(a, b);
  assert.equal(a.redactString('hit corp-42 now'), 'hit [REDACTED:INTERNAL] now');
  assert.deepEqual(a.scanString('hit corp-42 and corp-99'), [{ rule: 'custom', count: 2 }]);
});

test('claude adapter passes --verbose with stream-json, checks auth status JSON, captures early session_id, and handles exit=0 error events', async () => {
  const dir = makeTempDir('grow-loop-claude-fixes-');
  try {
    const mock = path.join(dir, 'claude-mock.cjs');
    const task = path.join(dir, 'task.md');
    fs.writeFileSync(task, 'hello claude', 'utf8');
    fs.writeFileSync(mock, `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('2.1.308 (Claude Code)'); process.exit(0); }
      if (args[0] === 'auth' && args[1] === 'status') {
        const loggedIn = !args.includes('--logged-out');
        console.log(JSON.stringify({ loggedIn, email: 'secret@example.com' }));
        process.exit(0);
      }
      if (args.includes('--output-format') && args.includes('stream-json') && !args.includes('--verbose')) {
        console.error('Error: When using --print, --output-format=stream-json requires --verbose');
        process.exit(1);
      }
      require('node:fs').readFileSync(0, 'utf8');
      console.log(JSON.stringify({ type: 'system', session_id: 'early-sid-1' }));
      if (args.includes('--quota-zero-exit')) {
        console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: "You've hit your limit" }));
        process.exit(0);
      }
      if (args.includes('--generic-zero-error')) {
        console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'permission denied for Bash' }));
        process.exit(0);
      }
      console.log(JSON.stringify({ type: 'result', result: 'ok with sk-1234567890abcdef123456' }));
    `, 'utf8');

    const adapter = getAdapter('claude');
    const built = adapter.buildArgs({ executable: process.execPath, prefix_args: [mock] }, { readOnly: true });
    const tuned = adapter.buildArgs({ executable: process.execPath, prefix_args: [mock],
      reasoning_effort_by_stage: { recheck: 'medium' }, reasoning_effort: 'medium'
    }, { readOnly: true, resumeSessionId: 'review-thread' });
    assert.equal(tuned.args[tuned.args.indexOf('--effort') + 1], 'medium');
    assert.ok(tuned.args.includes('plan') && tuned.args.includes('review-thread'));
    assert.ok(built.args.includes('--verbose'), `expected --verbose in ${built.args.join(' ')}`);
    assert.ok(built.args.includes('stream-json'));

    const loggedInProbe = await adapter.probe('c1', { executable: process.execPath, prefix_args: [mock] }, { cwd: dir });
    assert.equal(loggedInProbe.available, true);
    assert.equal(loggedInProbe.auth_status, 'verified_by_cli');
    assert.equal(loggedInProbe.account_hint, 'claude-cli');

    const loggedOutProbe = await adapter.probe('c2', { executable: process.execPath, prefix_args: [mock, '--logged-out'] }, { cwd: dir });
    // Note: prefix_args puts --logged-out before auth status; test real loggedOut branch via wrapper
    const loggedOutMock = path.join(dir, 'claude-loggedout.cjs');
    fs.writeFileSync(loggedOutMock, `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('2.1.308'); process.exit(0); }
      if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({ loggedIn: false })); process.exit(0); }
    `, 'utf8');
    const outProbe = await adapter.probe('c2', { executable: process.execPath, prefix_args: [loggedOutMock] }, { cwd: dir });
    assert.equal(outProbe.available, false);
    assert.equal(outProbe.auth_status, 'missing');
    assert.equal(outProbe.error, 'claude_not_logged_in');
    assert.ok(loggedOutProbe);

    let earlySid = null;
    const okRunDir = path.join(dir, 'run-ok');
    const okRes = await adapter.run({
      instanceId: 'c1',
      cfg: { executable: process.execPath, prefix_args: [mock] },
      repoDir: dir,
      runDir: okRunDir,
      taskFilePath: task,
      stage: 'implement',
      onSessionStarted(sid) { earlySid = sid; }
    });
    assert.equal(okRes.status, 'completed');
    assert.equal(earlySid, 'early-sid-1');
    // Log on disk must already be redacted before write
    const diskLog = fs.readFileSync(path.join(okRunDir, 'stdout.log'), 'utf8');
    assert.ok(!diskLog.includes('sk-1234567890abcdef123456'), 'secret must be redacted in stdout.log');
    assert.ok(diskLog.includes('[REDACTED:API_KEY]'));

    const quotaRes = await adapter.run({
      instanceId: 'c1',
      cfg: { executable: process.execPath, prefix_args: [mock], extra_args: ['--quota-zero-exit'] },
      repoDir: dir,
      runDir: path.join(dir, 'run-quota'),
      taskFilePath: task,
      stage: 'implement'
    });
    assert.equal(quotaRes.status, 'infra_error');
    assert.equal(quotaRes.infra_error, 'INFRA_QUOTA');

    const failRes = await adapter.run({
      instanceId: 'c1',
      cfg: { executable: process.execPath, prefix_args: [mock], extra_args: ['--generic-zero-error'] },
      repoDir: dir,
      runDir: path.join(dir, 'run-err'),
      taskFilePath: task,
      stage: 'implement'
    });
    assert.equal(failRes.status, 'failed');
    assert.equal(failRes.infra_error, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('infra classifier recognizes real Claude/Codex quota limits, exit=0 CLI error events, and Chinese cmd errors', () => {
  assert.equal(classifyInfraError(1, '', "You've hit your limit · resets 3pm", false), 'INFRA_QUOTA');
  assert.equal(classifyInfraError(1, '', 'Error: usage limit reached', false), 'INFRA_QUOTA');
  assert.equal(classifyInfraError(1, '', 'You\u2019ve hit your usage limit. Try again later.', false), 'INFRA_QUOTA');
  assert.equal(
    classifyInfraError(0, JSON.stringify({ type: 'turn.failed', error: { message: 'You\u2019ve hit your usage limit' } }), '', false),
    'INFRA_QUOTA'
  );
  assert.equal(
    classifyInfraError(0, JSON.stringify({ type: 'result', is_error: true, result: "You've hit your limit" }), '', false),
    'INFRA_QUOTA'
  );
  assert.equal(classifyInfraError(1, '', "'claude' 不是内部或外部命令，也不是可运行的程序", false), 'INFRA_CLI_CRASH');
});

test('codex adapter treats exit=0 turn.failed as failure or infra_error instead of completed', async () => {
  const dir = makeTempDir('grow-loop-codex-turnfail-');
  try {
    const mock = path.join(dir, 'codex-mock.cjs');
    const task = path.join(dir, 'task.md');
    fs.writeFileSync(task, 'hello codex', 'utf8');
    fs.writeFileSync(mock, `
      require('node:fs').readFileSync(0, 'utf8');
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }));
      console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You\\u2019ve hit your usage limit' } }));
      process.exit(0);
    `, 'utf8');
    const res = await codexAdapter.run({
      instanceId: 'codex-1',
      cfg: { executable: process.execPath, prefix_args: [mock] },
      repoDir: dir,
      runDir: path.join(dir, 'run-1'),
      taskFilePath: task,
      stage: 'implement'
    });
    assert.equal(res.status, 'infra_error');
    assert.equal(res.infra_error, 'INFRA_QUOTA');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runAdapterProcess kills entire process tree on timeout and AbortSignal and decodes Windows GBK stderr', async () => {
  const dir = makeTempDir('grow-loop-proctree-');
  try {
    const sleeper = path.join(dir, 'sleeper.cjs');
    fs.writeFileSync(sleeper, 'setTimeout(() => console.log("late"), 15000);\n', 'utf8');
    let cmdPath = process.execPath;
    let cmdArgs = [sleeper];
    if (process.platform === 'win32') {
      const shim = path.join(dir, 'shim.cmd');
      fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${sleeper}"\r\n`, 'utf8');
      cmdPath = shim;
      cmdArgs = [];
    }

    // Timeout must kill grandchild promptly instead of waiting 15s
    const t0 = Date.now();
    const timedOut = await runAdapterProcess({
      command: cmdPath,
      args: cmdArgs,
      cwd: dir,
      runDir: path.join(dir, 'run-timeout'),
      timeoutSec: 1
    });
    const timeoutElapsed = Date.now() - t0;
    assert.equal(timedOut.timedOut, true);
    assert.ok(timeoutElapsed < 6000, `expected process-tree timeout < 6s, got ${timeoutElapsed}ms`);

    // AbortSignal must cancel grandchild promptly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const t1 = Date.now();
    const aborted = await runAdapterProcess({
      command: cmdPath,
      args: cmdArgs,
      cwd: dir,
      runDir: path.join(dir, 'run-abort'),
      timeoutSec: 30,
      signal: ac.signal
    });
    const abortElapsed = Date.now() - t1;
    assert.equal(aborted.aborted, true);
    assert.ok(abortElapsed < 5000, `expected AbortSignal cancel < 5s, got ${abortElapsed}ms`);

    // Windows GBK error bytes on stderr with default utf-8 encoding must decode cleanly
    if (process.platform === 'win32') {
      const gbkEmitter = path.join(dir, 'gbk-err.cjs');
      // GBK bytes for "'foo' 不是内部或外部命令"
      fs.writeFileSync(gbkEmitter, `
        process.stderr.write(Buffer.from('27666f6f2720b2bbcac7c4dab2bfbbf2cde2b2bfc3fcc1ee0a', 'hex'));
        process.exit(1);
      `, 'utf8');
      const gbkRes = await runAdapterProcess({
        command: process.execPath,
        args: [gbkEmitter],
        cwd: dir,
        runDir: path.join(dir, 'run-gbk'),
        timeoutSec: 10
      });
      assert.ok(gbkRes.stderrTail.includes('不是内部或外部命令'), `expected decoded Chinese error, got: ${gbkRes.stderrTail}`);
      assert.equal(classifyInfraError(gbkRes.exitCode, gbkRes.stdoutTail, gbkRes.stderrTail, false), 'INFRA_CLI_CRASH');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('out-of-scope check pauses instead of silently allowing COMMIT when Git fails inside a Git repo', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'A', scope_files: ['app.mjs'] }]);
  try {
    const cli = (...args) => runCli(args, repoDir);
    fixtureGit(repoDir, 'init');
    fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'v1\n', 'utf8');
    fixtureCommit(repoDir, 'init', 'app.mjs');
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('pass'));

    // Break .git/HEAD to make `git status` fail while inside an initialized Git repo
    const headPath = path.join(repoDir, '.git', 'HEAD');
    const origHead = fs.readFileSync(headPath, 'utf8');
    fs.writeFileSync(headPath, 'corrupted-not-a-ref\n', 'utf8');
    const paused = cli('next');
    assert.equal(paused.action, 'PAUSE_FOR_HUMAN');
    assert.equal(paused.gate.reason, 'OUT_OF_SCOPE_CHANGE');
    assert.equal(paused.gate.git_unavailable, true);

    // Restore HEAD and verify revert action rechecks and allows COMMIT
    fs.writeFileSync(headPath, origHead, 'utf8');
    const resumed = cli('resume', '--action', 'revert', '--decision', 'Git 状态已恢复正常。');
    assert.equal(resumed.status, 'READY_TO_COMMIT');
    assert.equal(cli('next').action, 'COMMIT');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

const ENGLISH_SENTENCE = /[A-Za-z][\w'-]*(?:[ ,]+[A-Za-z][\w'-]*){3,}/;

function assertThreePartStop(question) {
  assert.ok(question, 'expected a question');
  const { body, options } = question;
  assert.match(body, /^为什么停：\S/m);
  assert.match(body, /^现在什么情况：$/m);
  assert.match(body, /^(?:怎么选|下一步)：$/m);
  if (options.length) {
    assert.match(body, /^建议：\S/m);
    for (const { label } of options.filter(({ id }) => !id.startsWith('switch_instance:'))) assert.ok(body.includes(`「${label}」：`), label);
  }
  assert.doesNotMatch(body, ENGLISH_SENTENCE);
}

test('停下的问题三段齐全、没有整句英文', async (t) => {
  const pausedWith = (gate, packOverrides = {}) => {
    const setup = setupCtx([{ id: 'W', ...packOverrides }]);
    startOrAdvanceActivePack(setup.ctx);
    const pack = setup.ctx.state.packs.W;
    pack.status = 'PAUSED_FOR_HUMAN';
    pack.gate = gate;
    return { setup, pack };
  };
  const cases = {
    AMBIGUITY: () => {
      const setup = setupCtx([{ id: 'W', open_questions: ['列表按时间还是按名字排？'] }]);
      return { setup, result: startOrAdvanceActivePack(setup.ctx) };
    },
    EXTERNAL_EFFECT: () => {
      const setup = setupCtx([{ id: 'W', external_effects: ['给客户发通知邮件'] }]);
      return { setup, result: startOrAdvanceActivePack(setup.ctx) };
    },
    BLAST_RADIUS_SPLIT: () => {
      const setup = setupCtx([{ id: 'W', estimated_files: 80 }]);
      return { setup, result: startOrAdvanceActivePack(setup.ctx) };
    },
    BUDGET_EXCEEDED: () => {
      const setup = setupCtx([{ id: 'W' }]);
      startOrAdvanceActivePack(setup.ctx);
      let result;
      for (let attempt = 0; attempt < 5; attempt++) {
        recordImplementOutcome(setup.ctx, { passed: true });
        result = recordVerifyOutcome(setup.ctx, {
          passed: false, source: 'cli', runDirs: [], summary: '「npm test」退出码 1：expected 2',
          failure: { command: 'npm test', exit_code: 1, assertion_lines: ['AssertionError: expected 1 to equal 2'], excerpt: '', test_names: [] }
        });
      }
      assert.match(result.question.body, /最后一次没过的是测试：npm test，退出码 1\n {2}AssertionError/);
      return { setup, result };
    },
    BUDGET_EXCEEDED_IMPLEMENT: () => {
      const setup = setupCtx([{ id: 'W' }]);
      startOrAdvanceActivePack(setup.ctx);
      let result;
      for (let attempt = 0; attempt < 5; attempt++) result = recordImplementOutcome(setup.ctx, { passed: false });
      assert.match(result.question.body, /最后一次没过：开发失败（执行者没写原因）/);
      return { setup, result, kind: 'BUDGET_EXCEEDED' };
    },
    REVIEW_CAP_REACHED: () => {
      const setup = setupCtx([{ id: 'W', risk: 'high' }]);
      startOrAdvanceActivePack(setup.ctx);
      let result;
      for (let round = 0; round < 2; round++) {
        recordImplementOutcome(setup.ctx, { passed: true });
        recordVerifyOutcome(setup.ctx, { passed: true });
        result = recordReviewOutcome(setup.ctx, { verdict: 'fail', findings: [{ severity: 'HIGH', title: '保存前没检查空输入', locator: 'src/save.mjs' }] });
      }
      assert.match(result.question.body, /为什么停：二档的 2 次审查都没过。/);
      assert.match(result.question.body, /最后一版已审过。\n挡住的问题（1 条）：\n- \[HIGH\] 保存前没检查空输入（src\/save\.mjs）/);
      return { setup, result };
    },
    INFRA_BLOCKED: () => {
      const setup = setupCtx([{ id: 'W' }]);
      startOrAdvanceActivePack(setup.ctx);
      const result = recordImplementOutcome(setup.ctx, { infraError: 'INFRA_TOOL_REPORTED', summary: 'status: provider_error；provider_errors: permission_denied' });
      assert.match(result.question.body, /一档已修复 0 次，二档已修复 0 次。\n工具原话：status: provider_error；provider_errors: permission_denied/);
      return { setup, result };
    },
    EXECUTOR_BLOCKED: () => {
      const setup = setupCtx([{ id: 'W' }]);
      startOrAdvanceActivePack(setup.ctx);
      return { setup, result: recordImplementOutcome(setup.ctx, { blockedReason: '- 卡在哪：缺接口地址\n- 需要人做什么：在配置里填上接口地址' }) };
    },
    EXTERNAL_COMMIT: () => pausedWith({
      reason: 'EXTERNAL_COMMIT', summary: '外部提交改到了保护文件', allowed_resume_actions: ['approve', 'abort'],
      external_commits: [{ sha: 'abc1234', files: ['src/save.mjs'] }], conflicting_files: ['src/save.mjs']
    }),
    OUT_OF_SCOPE_CHANGE: () => pausedWith({
      reason: 'OUT_OF_SCOPE_CHANGE', summary: '发现本包范围外的改动', allowed_resume_actions: ['expand', 'revert', 'ignore', 'abort'],
      out_of_scope_files: [{ path: 'README.md', status: 'M' }], resume_status: 'VERIFY'
    }),
    RELEASE: () => pausedWith({ reason: 'RELEASE', summary: '要把分支推到远端', allowed_resume_actions: ['approve', 'abort'] }),
    REVIEWER_INVALID: () => {
      const setup = setupCtx([{ id: 'W' }], { routing: { tier1: 'tier1-cli', tier2: 'tier2-cli', reviewer: 'self' } });
      startOrAdvanceActivePack(setup.ctx);
      recordImplementOutcome(setup.ctx, { passed: true });
      recordVerifyOutcome(setup.ctx, { passed: true });
      const result = startOrAdvanceActivePack(setup.ctx);
      assert.match(result.question.body, /为什么停：审查员不能是总控自己（「self」）。/);
      assert.ok(result.question.options.some(({ label }) => label === '改用 reviewer-cli 并重新执行'));
      assert.ok(!result.question.options.some(({ label }) => label.includes('tier1-cli')));
      return { setup, result };
    },
    NEEDS_FILL: () => ({ setup: setupCtx([{ id: 'W', goal: '' }]) }),
    BLOCKED_DEPENDENCY: () => ({ setup: setupCtx([{ id: 'A' }, { id: 'W', depends_on: ['A'] }]) })
  };
  for (const [kind, build] of Object.entries(cases)) {
    await t.test(`停下的问题三段齐全：${kind}`, () => {
      const { setup, result, pack, kind: expectedKind = kind } = build();
      try {
        const target = pack ?? setup.ctx.state.packs.W;
        const question = buildQuestion(setup.ctx, target);
        if (result?.question) assert.deepEqual(question, result.question);
        assert.equal(question.kind, expectedKind);
        assertThreePartStop(question);
      } finally {
        fs.rmSync(setup.repoDir, { recursive: true, force: true });
      }
    });
  }
  await t.test('停下的问题三段齐全：MANIFEST_CHANGED', () => {
    const { repoDir, ctx } = setupCtx([{ id: 'W' }]);
    try {
      writeJsonAtomic(ctx.paths.manifestPath, { ...ctx.manifest, packs: [...ctx.manifest.packs, startablePack({ id: 'X' })] });
      const { question } = runCli(['status', '--format', 'shell'], repoDir);
      assert.equal(question.kind, 'MANIFEST_CHANGED');
      assertThreePartStop(question);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

test('classifyInfraError recognizes tool-reported status lines and permission errors', () => {
  const statusLine = JSON.stringify({ provider: 'agy', status: 'provider_error', exit_code: 0, provider_errors: ['permission_denied'] });
  assert.equal(classifyInfraError(1, statusLine, '', false), 'INFRA_TOOL_REPORTED');
  assert.equal(classifyInfraError(0, statusLine, '', false), 'INFRA_TOOL_REPORTED');
  assert.equal(classifyInfraError(3, JSON.stringify({ status: 'process_error', provider_errors: ['error'] }), '', false), 'INFRA_TOOL_REPORTED');
  assert.equal(classifyInfraError(1, '', 'Error: EACCES: permission denied, open C:\\repo\\a.txt', false), 'INFRA_TOOL_REPORTED');
  // Quota and auth keep their own classes; an ordinary failure stays a code failure.
  assert.equal(classifyInfraError(1, '', 'HTTP 429 too many requests', false), 'INFRA_QUOTA');
  assert.equal(classifyInfraError(1, '', 'AssertionError: expected 1 to equal 2', false), null);
  assert.equal(classifyInfraError(0, JSON.stringify({ type: 'assistant', text: 'status provider_error' }), '', false), null);
  assert.equal(describeToolFailure(`${JSON.stringify({ status: 'starting' })}\n${statusLine}`, '', 1), 'status: provider_error；provider_errors: permission_denied');
  assert.equal(describeToolFailure('', '', 3), '工具没交回任何说明，退出码 3');
});

test('dispatch charges no repair for a tool-reported error or a silent exit unless the executor handed back a note', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt'] }], { verification: { commands: [] } });
  const mock = path.join(repoDir, 'mock-agent.cjs');
  const modeFile = path.join(repoDir, 'mode.txt');
  const readPack = () => readJsonSafe(ctx.paths.statePath).packs.W;
  try {
    fs.writeFileSync(mock, [
      "const fs = require('node:fs');",
      "if (process.argv.includes('--version')) { console.log('mock 1.0'); process.exit(0); }",
      `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();`,
      "if (mode === 'env') { console.log(JSON.stringify({ status: 'provider_error', provider_errors: ['permission_denied'] })); process.exit(1); }",
      "if (mode === 'silent') process.exit(3);",
      "console.log(JSON.stringify({ status: 'process_error', provider_errors: ['error'] }));",
      "console.log(['## 原因', '改了', '## 怎么解决的', '改了文件', '## 怎么验证的', '没跑'].join('\\n'));",
      'process.exit(2);'
    ].join('\n'));
    ctx.config.executors['tier1-cli'] = { kind: 'custom-cmd', executable: process.execPath, args: [mock], model: 'mock-model', pass_stdin: false };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    runCli(['next'], repoDir);

    fs.writeFileSync(modeFile, 'env');
    const env = runCli(['dispatch'], repoDir);
    assert.equal(env.transition.outcome, 'paused_infra_blocked');
    assert.equal(env.transition.gate.error_class, 'INFRA_TOOL_REPORTED');
    assert.equal(env.transition.gate.tool_said, 'status: provider_error；provider_errors: permission_denied');
    assert.deepEqual([readPack().tier1_repairs, readPack().repair_rounds ?? 0], [0, 0]);
    assertThreePartStop(env.question);

    runCli(['resume', '--action', 'retry', '--decision', '已补权限'], repoDir);
    fs.writeFileSync(modeFile, 'silent');
    const silent = runCli(['dispatch'], repoDir);
    assert.equal(silent.transition.gate.error_class, 'INFRA_NO_OUTPUT');
    assert.match(silent.question.body, /工具没交回任何说明，退出码 3。/);
    assert.equal(readPack().tier1_repairs, 0);

    // With a completion note the run is judged by its exit code, as before.
    runCli(['resume', '--action', 'retry', '--decision', '再试'], repoDir);
    fs.writeFileSync(modeFile, 'env-with-note');
    const withNote = runCli(['dispatch'], repoDir);
    assert.equal(withNote.transition.outcome, 'repair_tier1');
    assert.equal(readPack().tier1_repairs, 1);
    const events = readEvents(ctx.paths.eventsPath);
    assert.equal(events.filter(({ type }) => type === 'infra_failure').length, 2);
    assert.equal(events.filter(({ type, gate_reason: reason }) => type === 'gate_paused' && reason === 'INFRA_BLOCKED').length, 2);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

function runCliText(args, cwd) {
  return execFileSync(process.execPath, [CLI_PATH, ...args, '--repo', cwd], { encoding: 'utf8', env: { ...process.env, GROW_LOOP_STATE_DIR: '' } });
}

test('旧派单的结果晚到时丢弃并留一条记录', async () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt'] }], { verification: { commands: [] } });
  const mock = path.join(repoDir, 'slow-agent.cjs');
  const release = path.join(repoDir, 'release.txt');
  try {
    fs.writeFileSync(mock, [
      "const fs = require('node:fs');",
      "if (process.argv.includes('--version')) { console.log('slow 1.0'); process.exit(0); }",
      'const started = Date.now();',
      `const wait = () => fs.existsSync(${JSON.stringify(release)}) || Date.now() - started > 20000`,
      "  ? console.log(['## 原因', '慢', '## 怎么解决的', '等', '## 怎么验证的', '没跑'].join('\\n')) : setTimeout(wait, 50);",
      'wait();'
    ].join('\n'));
    ctx.config.executors['tier1-cli'] = { kind: 'custom-cmd', executable: process.execPath, args: [mock], model: 'slow-model', pass_stdin: false };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    runCli(['next'], repoDir);
    const pending = promisify(execFile)(process.execPath, [CLI_PATH, 'dispatch', '--repo', repoDir], { env: { ...process.env, GROW_LOOP_STATE_DIR: '' } });
    // Wait until the executor is running, past the version probe.
    for (let tries = 0; tries < 200 && !readEvents(ctx.paths.eventsPath).some(({ type }) => type === 'dispatch_started'); tries++) await delay(50);
    const state = readJsonSafe(ctx.paths.statePath);
    const staleRunId = state.packs.W.inflight_run.run_id;
    // A newer dispatch took over the pack while the first one was still running.
    state.packs.W.inflight_run = { ...state.packs.W.inflight_run, run_id: 'newer-run', pid: null };
    saveState(ctx.stateDir, state);
    fs.writeFileSync(release, 'go');
    const { stdout } = await pending;
    assert.equal(JSON.parse(stdout).transition, null);
    const dropped = readEvents(ctx.paths.eventsPath).filter(({ type }) => type === 'stale_result_dropped');
    assert.deepEqual(dropped.map(({ run_id: runId, current_run_id: current, stage }) => [runId, current, stage]), [[staleRunId, 'newer-run', 'implement']]);
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.status, 'IMPLEMENT');
    assert.match(runCliText(['report'], repoDir), /- 丢弃的旧派单结果：1 次/);
    console.log(`丢弃旧结果：派单号 ${staleRunId}`);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('practice scenarios for batch 1 stop or commit where VERIFY.md says', () => {
  const root = makeTempDir('grow-loop-practice-');
  const practice = (...args) => execFileSync(process.execPath, [path.join(PKG_ROOT, 'scripts', 'practice.mjs'), ...args], { encoding: 'utf8' });
  try {
    assert.equal(practice('list').trim().split(/\r?\n/).length, 18);

    const single = path.join(root, 'one-pack');
    practice('tier1-review-cap', '--out', single);
    const drive = () => runCli(['run-pack', '--pack', 'P1'], single);
    assert.equal(drive().action, 'PREFLIGHT_REQUIRED');
    runCli(['next'], single);
    assert.equal(drive().action, 'PREVIEW_REQUIRED');
    const preview = runCli(['dispatch', '--dry-run'], single);
    assert.equal(preview.next_command, 'grow-loop run-pack --pack P1');
    assert.equal(runCli(['status', '--brief'], single).now.next_command, preview.next_command);
    const taskFile = path.join(preview.run_dir, 'task.md');
    const original = fs.readFileSync(taskFile);
    fs.appendFileSync(taskFile, 'changed after preview');
    assert.equal(drive().action, 'PREVIEW_REQUIRED');
    fs.writeFileSync(taskFile, original);
    assert.match(runCliFailure(['run-pack', '--pack', 'P1', '--dry-run'], single).stderr, /不支持/);
    assert.equal(runCli(['run-pack', '--pack', 'P2'], single).action, 'CHECK_STATUS');
    const receipt = drive();
    assert.equal(receipt.action, 'READY_TO_COMMIT', JSON.stringify(receipt));
    assert.equal(receipt.steps[0].run_dir, preview.run_dir);
    assert.deepEqual(receipt.steps.map(step => step.stage), Array(3).fill(['implement', 'verify', 'review']).flat());
    assert.equal(receipt.passed_by, 'review');
    assert.equal(runCli(['next'], single).action, 'COMMIT');
    assert.equal(drive().steps.length, 0);

    const t1 = path.join(root, 't1');
    assert.match(practice('tier1-review-cap', '--out', t1, '--run'), /派审查（二档第 1 次）：通过，可以提交[\s\S]*全部完成/);
    assert.match(runCliText(['report'], t1), /\| P1 \| 已提交 \| 2 \| 一档审 2 次，二档审 1 次 \| 0 次 \| 审查通过（二档第 1 次） \|/);

    const t2 = path.join(root, 't2');
    assert.match(practice('tier2-review-cap', '--out', t2, '--run'), /为什么停：二档的 2 次审查都没过。[\s\S]*最后一版已审过。/);
    assert.equal(runCli(['run-pack', '--pack', 'P1'], t2).action, 'PAUSE_FOR_HUMAN');
    const { question } = runCli(['status', '--format', 'shell', '--repo', t2]);
    runCli(['answer', '--question', question.id, '--option', 'repair', '--text', '再修一轮', '--repo', t2]);
    practice('continue', '--out', t2);
    const tail = practice('events', '--out', t2, '--last', '6').trim().split(/\r?\n/);
    assert.deepEqual(tail.map((line) => line.split(' ')[1]), ['停下', '你的回答', '开发完成', '测试', '审查', '提交']);
    assert.match(tail[4], /二档第 3 次 通过/);

    for (const [name, said] of [['tool-env-error', /工具原话：status: provider_error；provider_errors: permission_denied/], ['tool-silent-exit', /工具没交回任何说明，退出码 3。/]]) {
      const text = practice(name, '--out', path.join(root, name), '--run');
      assert.match(text, /—— 停下了：执行工具遇到环境问题/);
      assert.match(text, /一档已修复 0 次，二档已修复 0 次。/);
      assert.match(text, said);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('再修一轮 gives exactly one fix, test and review, then comes back to the human', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', risk: 'high' }]);
  try {
    startOrAdvanceActivePack(ctx);
    for (let round = 0; round < 2; round++) {
      recordImplementOutcome(ctx, { passed: true });
      recordVerifyOutcome(ctx, { passed: true });
      recordReviewOutcome(ctx, { verdict: 'fail', findings: [{ severity: 'HIGH', title: '还没修好', locator: 'src/a.mjs' }] });
    }
    assert.equal(ctx.state.packs.W.gate.reason, ALLOWED_GATE_REASONS.REVIEW_CAP_REACHED);
    // Started on tier2, so tier1 shows no reviews.
    assert.match(buildQuestion(ctx, ctx.state.packs.W).body, /一档审了 0 次，二档审了 2 次。/);
    resumeFromGate(ctx, { action: 'repair', decision: '再修一轮' });
    recordImplementOutcome(ctx, { passed: true });
    const failed = recordVerifyOutcome(ctx, { passed: false, summary: '「npm test」退出码 1' });
    assert.equal(failed.outcome, 'paused_budget_exceeded');
    assert.match(failed.question.body, /为什么停：二档的修复机会用完了，最后一次还是没过。/);
    assert.match(failed.question.body, /当前这一版测试没过，也还没审过。/);
    assert.throws(() => resumeFromGate(ctx, { action: 'commit', decision: '  ' }), /允许提交需要填写非空的 --decision 原话/);
    assert.equal(failed.question.options.find(({ id }) => id === 'commit').needs_text, true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a failed implement run without a note counts against the code unless it printed nothing', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt'] }], { verification: { commands: [] } });
  const mock = path.join(repoDir, 'mock-agent.cjs');
  const modeFile = path.join(repoDir, 'mode.txt');
  try {
    fs.writeFileSync(mock, [
      "const fs = require('node:fs');",
      "if (process.argv.includes('--version')) { console.log('mock 1.0'); process.exit(0); }",
      `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();`,
      "if (mode === 'assert') { console.error('AssertionError: expected 1, got 0'); process.exit(1); }",
      "if (mode === 'eacces') { console.error('Error: EACCES: permission denied, open app.txt'); process.exit(0); }",
      "console.log(JSON.stringify({ status: 'process_error', message: '磁盘已满，无法写工作区', exit_code: 3 }));",
      'process.exit(3);'
    ].join('\n'));
    ctx.config.executors['tier1-cli'] = { kind: 'custom-cmd', executable: process.execPath, args: [mock], model: 'mock-model', pass_stdin: false };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    runCli(['next'], repoDir);

    fs.writeFileSync(modeFile, 'assert');
    const code = runCli(['dispatch'], repoDir);
    assert.equal(code.transition.outcome, 'repair_tier1');
    const events = readEvents(ctx.paths.eventsPath);
    assert.match(events.findLast(({ type }) => type === 'repair_scheduled').summary, /退出码 1：AssertionError: expected 1, got 0/);

    fs.writeFileSync(modeFile, 'eacces');
    const permission = runCli(['dispatch'], repoDir);
    assert.equal(permission.transition.gate.error_class, 'INFRA_TOOL_REPORTED');
    assert.match(permission.question.body, /工具原话：Error: EACCES: permission denied/);

    runCli(['resume', '--action', 'retry', '--decision', '已补权限'], repoDir);
    fs.writeFileSync(modeFile, 'message');
    const message = runCli(['dispatch'], repoDir);
    assert.equal(message.transition.gate.tool_said, 'status: process_error；message: 磁盘已满，无法写工作区');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.tier1_repairs, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a commit that differs from the reviewed version says so in how it passed', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt', 'notes.txt'] }]);
  const cli = (...args) => runCli(args, repoDir);
  try {
    fixtureGit(repoDir, 'init');
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v1\n');
    fixtureCommit(repoDir, 'init', 'app.txt');
    cli('next');
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v2\n');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('pass'));
    // The coordinator edits the file after the review, then commits.
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v3\n');
    fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'later\n');
    fixtureCommit(repoDir, 'W', 'app.txt', 'notes.txt');
    cli('record', 'commit', '--from-git');
    const pack = readJsonSafe(ctx.paths.statePath).packs.W;
    assert.deepEqual(pack.passed_by.changed_after_review, ['app.txt', 'notes.txt']);
    assert.equal(pack.reviewed_tree, undefined);
    assert.match(runCliText(['report'], repoDir), /审查通过（一档第 1 次）；提交的内容和审查时看到的不一样，有 2 个文件：app\.txt、notes\.txt/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a commit identical to the reviewed version is simply reviewed', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt'] }]);
  const cli = (...args) => runCli(args, repoDir);
  try {
    fixtureGit(repoDir, 'init');
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v1\n');
    fixtureCommit(repoDir, 'init', 'app.txt');
    cli('next');
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v2\n');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('pass'));
    fixtureCommit(repoDir, 'W', 'app.txt');
    cli('record', 'commit', '--from-git');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.passed_by.changed_after_review, undefined);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a commit that leaves out reviewed changes is not reported as simply reviewed', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt', 'notes.txt'] }]);
  const cli = (...args) => runCli(args, repoDir);
  try {
    fixtureGit(repoDir, 'init');
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v1\n');
    fixtureCommit(repoDir, 'init', 'app.txt');
    cli('next');
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v2\n');
    fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'reviewed\n');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('pass'));
    fixtureCommit(repoDir, 'W', 'app.txt');
    cli('record', 'commit', '--from-git');
    assert.deepEqual(readJsonSafe(ctx.paths.statePath).packs.W.passed_by.changed_after_review, ['notes.txt']);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('tool problems on stderr are quoted by their own line, and hand-recorded test failures keep their words', () => {
  assert.equal(describeToolFailure('', 'Error: EACCES: permission denied, open app.txt\n    at a (x.js:1)\n    at b (x.js:2)\n    at c (x.js:3)\n    at d (x.js:4)', 0),
    'Error: EACCES: permission denied, open app.txt');
  assert.equal(describeToolFailure('', JSON.stringify({ status: 'process_error', message: '磁盘已满' }), 3), 'status: process_error；message: 磁盘已满');

  const { repoDir, ctx } = setupCtx([{ id: 'W', risk: 'high' }], { budgets: { tier2_max_repairs: 5 } });
  try {
    startOrAdvanceActivePack(ctx);
    for (let round = 0; round < 2; round++) {
      recordImplementOutcome(ctx, { passed: true });
      recordVerifyOutcome(ctx, { passed: true });
      recordReviewOutcome(ctx, { verdict: 'fail', findings: [{ severity: 'HIGH', title: '还没修好' }] });
    }
    resumeFromGate(ctx, { action: 'repair', decision: '再修一轮' });
    recordImplementOutcome(ctx, { passed: true });
    const failed = recordVerifyOutcome(ctx, { passed: false, command: 'npm test', summary: '断言预期 1，实际 0' });
    assert.equal(failed.outcome, 'paused_budget_exceeded');
    // One repair after the first review, one granted round: two in all, not the budget of five.
    assert.match(failed.question.body, /一档已修复 0 次，二档已修复 2 次。/);
    assert.match(failed.question.body, /最后一次没过的是测试：npm test，断言预期 1，实际 0/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a tool that reports its problem on stderr or as a failed event charges no repair, and summaries are redacted', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt'] }], {
    verification: { commands: [] }, redaction: { extra_patterns: ['secret-marker-42'] }, budgets: { tier1_max_repairs: 0, tier2_max_repairs: 0 }
  });
  const mock = path.join(repoDir, 'mock-agent.cjs');
  const modeFile = path.join(repoDir, 'mode.txt');
  try {
    fs.writeFileSync(mock, [
      "const fs = require('node:fs');",
      "if (process.argv.includes('--version')) { console.log('mock 1.0'); process.exit(0); }",
      `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();`,
      "if (mode === 'stderr-status') { console.error(JSON.stringify({ status: 'process_error', message: '磁盘已满' })); process.exit(3); }",
      "if (mode === 'event') { console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'stream disconnected' } })); process.exit(1); }",
      "console.log('打印了 secret-marker-42 然后失败'); process.exit(1);"
    ].join('\n'));
    ctx.config.executors['tier1-cli'] = { kind: 'custom-cmd', executable: process.execPath, args: [mock], model: 'mock-model', pass_stdin: false };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    runCli(['next'], repoDir);

    fs.writeFileSync(modeFile, 'stderr-status');
    const status = runCli(['dispatch'], repoDir);
    assert.equal(status.transition.gate.tool_said, 'status: process_error；message: 磁盘已满');
    runCli(['resume', '--action', 'retry', '--decision', '清了磁盘'], repoDir);
    fs.writeFileSync(modeFile, 'event');
    assert.equal(runCli(['dispatch'], repoDir).transition.gate.error_class, 'INFRA_TOOL_REPORTED');
    runCli(['resume', '--action', 'retry', '--decision', '网络好了'], repoDir);
    fs.writeFileSync(modeFile, 'code');
    const code = runCli(['dispatch'], repoDir);
    assert.equal(code.transition.outcome, 'paused_budget_exceeded');
    const saved = fs.readFileSync(ctx.paths.statePath, 'utf8');
    assert.ok(!saved.includes('secret-marker-42'));
    assert.ok(!JSON.stringify(code).includes('secret-marker-42'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

const ACCEPTANCE_PACK = {
  id: 'W',
  acceptance_criteria: ['AC1 · 运行 npm test，最后一行是 ok', 'AC2 · 报名页显示「报名成功」', 'AC3 · 回执读起来像人写的'],
  acceptance_details: [
    { id: 'AC1', evidence: ['output'], checker: 'ai' },
    { id: 'AC2', evidence: ['screenshot'], checker: 'ai' },
    { id: 'AC3', evidence: ['file'], checker: 'human' }
  ]
};
const acceptanceResults = (results) => ['AC1', 'AC2'].map((id, index) => ({ id, result: results[index] ?? 'pass', evidence: `${id} 的证据` }));

test('a grow-me handoff keeps each criterion\'s evidence and checker', () => {
  const repoDir = makeTempDir('grow-loop-ac-handoff-');
  try {
    const handoff = path.join(repoDir, 'task.manifest.json');
    writeJsonAtomic(handoff, {
      project: 'p', upstream_source: 'grow-me session s / revision 1',
      packs: [{ id: 'W', title: 'W', goal: 'g', depends_on: [], acceptance_criteria: ACCEPTANCE_PACK.acceptance_criteria,
        acceptance_details: [...ACCEPTANCE_PACK.acceptance_details, { id: 'AC4', evidence: 'not-a-list', checker: 'robot' }],
        preserve_behaviors: ['C1 · 只能发送一次'],
        open_questions: [], external_effects: [], scope_files: [], tags: [] }]
    });
    const init = runCli(['init', '--handoff', handoff], repoDir);
    const [pack] = readJsonSafe(init.files.manifest).packs;
    assert.deepEqual(pack.acceptance_details, [...ACCEPTANCE_PACK.acceptance_details, { id: 'AC4', evidence: [], checker: 'ai' }]);
    assert.deepEqual(pack.preserve_behaviors, ['C1 · 只能发送一次']);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('implementation and review briefs carry the acceptance table and the project instructions', () => {
  const { repoDir, ctx } = setupCtx([ACCEPTANCE_PACK]);
  const cli = (...args) => runCli(args, repoDir);
  const brief = (result) => fs.readFileSync(path.join(result.run_dir, 'task.md'), 'utf8');
  try {
    fs.writeFileSync(path.join(repoDir, 'VERIFY.md'), '# 怎么验证\n');
    cli('next');
    const implement = brief(cli('dispatch', '--dry-run'));
    assert.match(implement, /- AC1 · 运行 npm test，最后一行是 ok（要交的证据：命令输出）/);
    assert.match(implement, /- AC3 · 回执读起来像人写的（人验，你不用交证据）/);
    assert.match(implement, /本地服务连接获准的测试依赖/);
    assert.match(implement, /\*\*项目说明书\*\*：仓库根目录的 `VERIFY\.md`/);
    assert.match(implement, /`## 怎么验证的` 按验收逐条写，每条一行，格式为 `- AC1：做了什么，看到什么，证据在哪`/);
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    const review = brief(cli('dispatch', '--stage', 'review', '--dry-run'));
    assert.match(review, /## 验收标准（逐条给结论）\n\n- 项目说明书：仓库根目录的 `VERIFY\.md`/);
    assert.match(review, /- AC2 · 报名页显示「报名成功」\n {2}- 要的证据：截图/);
    assert.match(review, /- AC3 · 回执读起来像人写的\n {2}- 人验，不用给结论。/);
    assert.match(review, /不要求 Loop 重跑/);
    assert.match(review, /不写库、不重放有副作用的请求/);
    assert.match(review, /"acceptance": \[\{"id":"AC1","result":"pass"/);
    assert.doesNotMatch(review, /"id":"AC3"/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a review report must give a result for each criterion the reviewer checks', () => {
  const ids = ['AC1', 'AC2', 'AC3'];
  const report = (acceptance) => parseReviewReport(reviewMarkdown('pass', [], acceptance), undefined, { acceptanceIds: ids });
  const all = ids.map((id) => ({ id, result: 'pass', evidence: `${id} 的输出` }));
  assert.deepEqual(report(all).acceptance, all);
  assert.deepEqual(report(all.slice(0, 2)).errors, ['acceptance: 漏了 AC3 的结论（每条不是人验的验收都要给 pass、fail 或 no_evidence）。']);
  assert.match(report([...all, { id: 'AC1', result: 'fail' }]).errors.join('\n'), /AC1 给了不止一次结论/);
  assert.match(report([...all, { id: 'AC9', result: 'pass' }]).errors.join('\n'), /AC9 不是这个包要审查员核对的验收/);
  assert.match(report([{ id: 'AC1', result: 'ok' }, ...all.slice(1)]).errors.join('\n'), /acceptance 1, result: expected pass, fail, or no_evidence/);
  assert.deepEqual(report([{ id: 'AC1', result: 'pass' }, ...all.slice(1)]).errors, ['acceptance: AC1 给了 pass，但没写在哪核对到的证据（evidence）。']);
  // A FAIL may rest on the acceptance results alone.
  const failOnAcceptance = parseReviewReport(reviewMarkdown('fail', [], [{ id: 'AC1', result: 'fail', note: '结果不对' }, ...all.slice(1)]), undefined, { acceptanceIds: ids });
  assert.equal(failOnAcceptance.verdict, 'FAIL');
  // When the human checks every criterion, a result for an unknown one is still caught.
  assert.match(parseReviewReport(reviewMarkdown('pass', [], [{ id: 'AC99', result: 'fail' }]), undefined, { acceptanceIds: [] }).errors.join('\n'), /AC99 不是这个包要审查员核对的验收/);
  assert.match(parseReviewReport(reviewMarkdown('pass', [], []), undefined, { acceptanceIds: ids }).errors.join('\n'), /漏了 AC1 的结论/);
});

test('missing evidence blocks closure and asks the coordinator for evidence without a repair', () => {
  const { repoDir, ctx } = setupCtx([ACCEPTANCE_PACK]);
  const cli = (...args) => runCli(args, repoDir);
  const report = path.join(repoDir, 'review.md');
  try {
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    fs.writeFileSync(report, reviewMarkdown('pass', [], acceptanceResults(['pass', 'no_evidence'])));
    assert.equal(cli('record', 'review', '--report', report, '--reviewer', 'reviewer-cli').outcome, 'evidence_incomplete');
    const pack = readJsonSafe(ctx.paths.statePath).packs.W;
    assert.equal(pack.tier1_repairs, 0);
    assert.deepEqual(pack.last_review.acceptance, acceptanceResults(['pass', 'no_evidence']));
    const pending = cli('next');
    assert.deepEqual([pending.action, pending.missing], ['EVIDENCE_INCOMPLETE', ['AC2']]);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('the evidence pack has an acceptance table with the executor evidence, the review result and an empty confirm column', () => {
  const { repoDir, ctx } = setupCtx([ACCEPTANCE_PACK]);
  const cli = (...args) => runCli(args, repoDir);
  const report = path.join(repoDir, 'review.md');
  const note = path.join(repoDir, 'note.md');
  try {
    cli('next');
    fs.writeFileSync(note, '## 原因\n加回执\n## 怎么解决的\n改了报名页\n## 怎么验证的\n- AC1：跑了 npm test，最后一行 ok 12\n' +
      '说明'.repeat(800) + '\n- AC2：截图在 shots/ok.png\n');
    cli('record', 'implement', '--passed', '--note-file', note);
    cli('record', 'verify', '--passed', '--allow-self-report');
    fs.writeFileSync(report, reviewMarkdown('pass', [], acceptanceResults([])));
    cli('record', 'review', '--report', report, '--reviewer', 'reviewer-cli');
    cli('evidence');
    const evidence = fs.readFileSync(ctx.paths.evidenceMdPath, 'utf8');
    const section = evidence.slice(evidence.indexOf('### 8. 验收对照表'));
    assert.match(section, /\| AC1 · 运行 npm test，最后一行是 ok \| 执行者交、审查员核对 \| 跑了 npm test，最后一行 ok 12 \| 通过：AC1 的证据 \| {2}\|/);
    assert.match(section, /\| AC2 · 报名页显示「报名成功」 \| 执行者交、审查员核对 \| 截图在 shots\/ok\.png \| 通过：AC2 的证据 \| {2}\|/);
    assert.match(section, /\| AC3 · 回执读起来像人写的 \| 你 \| 人验 \| 人验 \| {2}\|/);
    const changed = readJsonSafe(ctx.paths.manifestPath);
    changed.packs[0].acceptance_criteria[0] = 'AC1 · 并发报名只扣一次名额';
    writeJsonAtomic(ctx.paths.manifestPath, changed);
    cli('manifest-ack', '--reason', '补充并发条件');
    assert.equal(cli('next').action, 'VERIFY');
    cli('evidence');
    const updated = fs.readFileSync(ctx.paths.evidenceMdPath, 'utf8').split('### 8. 验收对照表')[1];
    assert.match(updated, /并发报名只扣一次名额/);
    assert.doesNotMatch(updated, /通过：AC1|最后一行 ok 12/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a wrong review finding can be withdrawn only with evidence the CLI can check', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const report = path.join(repoDir, 'review.md');
  const quote = path.join(repoDir, 'quote.txt');
  try {
    fixtureGit(repoDir, 'init');
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v1\n');
    fixtureCommit(repoDir, 'init', 'app.txt');
    cli('next');
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v1\nchecks empty input\n');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    assert.match(fail('review', 'withdraw', '--finding', '1', '--missing-locator', '--reason', 'x').stderr, /只能在审查没过、还没派修复之前撤回/);
    fs.writeFileSync(report, reviewMarkdown('fail', [
      { severity: 'HIGH', title: 'Old API left in legacy.txt', locator: 'src/legacy.txt#oldApi', rule: '下次删旧接口时搜一遍 legacy 目录' },
      { severity: 'HIGH', title: 'No empty-input check', locator: 'app.txt' },
      { severity: 'HIGH', title: 'Missing retry', locator: 'Retry.run', rule: '下次调外部服务时加重试' }
    ]));
    cli('record', 'review', '--report', report, '--reviewer', 'reviewer-cli');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.tier1_repairs, 1);
    const cardIds = () => loadCards(ctx).project.map(({ id }) => id);
    assert.deepEqual(cardIds(), ['P001', 'P002']);

    const withdraw = (...args) => ['review', 'withdraw', ...args, '--reason', '审错了'];
    assert.match(fail(...withdraw('--finding', '2', '--missing-locator')).stderr, /这个文件存在，不能用这个理由撤：app\.txt/);
    assert.match(fail(...withdraw('--finding', '3', '--missing-locator')).stderr, /不像文件路径/);
    assert.match(fail(...withdraw('--finding', '9', '--missing-locator')).stderr, /没有第 9 条挡住的问题/);
    assert.match(fail(...withdraw('--finding', '1', '--missing-locator', '--diff-quote', quote)).stderr, /exactly one of --missing-locator or --diff-quote/);
    fs.writeFileSync(quote, 'a line nobody wrote\n');
    assert.match(fail(...withdraw('--finding', '2', '--diff-quote', quote)).stderr, /贴的这几行不在本包的改动里：a line nobody wrote/);

    // Partial: the repair stays, without the withdrawn finding and its card, even after the card was edited by hand.
    const [written] = loadCards(ctx).project;
    fs.writeFileSync(written.file, fs.readFileSync(written.file, 'utf8').replace('# Old API left in legacy.txt', '# 删旧接口时漏了 legacy 目录'));
    fs.renameSync(written.file, path.join(path.dirname(written.file), 'P001-改过名字.md'));
    assert.equal(cli(...withdraw('--finding', '1', '--missing-locator')).remaining, 2);
    let pack = readJsonSafe(ctx.paths.statePath).packs.W;
    assert.deepEqual(pack.pending_blocking_findings.map(({ title }) => title), ['No empty-input check', 'Missing retry']);
    assert.deepEqual(cardIds(), ['P002']);
    assert.ok(readEvents(ctx.paths.eventsPath).some(({ type, lesson_id: id, reason }) => type === 'lesson_removed' && id === 'P001' && reason === 'finding_withdrawn'));
    const repair = fs.readFileSync(path.join(cli('dispatch', '--dry-run').run_dir, 'task.md'), 'utf8');
    assert.doesNotMatch(repair, /Old API left in legacy\.txt/);

    fs.writeFileSync(quote, '+checks empty input\n');
    cli(...withdraw('--finding', '1', '--diff-quote', quote));
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.status, 'IMPLEMENT');

    // Withdrawing the last one undoes the review's repair charge and sends the package to commit.
    fs.writeFileSync(quote, 'checks empty input\n');
    const all = cli(...withdraw('--finding', '1', '--diff-quote', quote));
    assert.deepEqual([all.outcome, all.withdrawn], ['review_passed', 3]);
    pack = readJsonSafe(ctx.paths.statePath).packs.W;
    assert.deepEqual([pack.status, pack.tier1_repairs, pack.repair_rounds ?? 0, pack.review_rounds], ['READY_TO_COMMIT', 0, 0, 1]);
    assert.deepEqual(cardIds(), []);
    assert.match(runCliText(['report'], repoDir), /- W 撤回 3 条审查意见：「Old API left in legacy\.txt」（审错了）/);
    fixtureCommit(repoDir, 'W', 'app.txt');
    cli('record', 'commit', '--from-git');
    assert.match(runCliText(['report'], repoDir), /审查通过（一档第 1 次，撤回 3 条审错的意见）/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('practice scenarios for batch 3 write, pick and share lesson cards where VERIFY.md says', () => {
  const root = makeTempDir('grow-loop-practice3-');
  const practice = (...args) => execFileSync(process.execPath, [path.join(PKG_ROOT, 'scripts', 'practice.mjs'), ...args], { encoding: 'utf8' });
  const out = (name) => path.join(root, name);
  const brief = (result) => fs.readFileSync(path.join(result.run_dir, 'task.md'), 'utf8');
  const cardsIn = (task) => (task.split('## 这个项目以前踩过的坑（照着做）')[1] ?? '').split(/\r?\n/)
    .filter((line) => line.startsWith('- **')).map((line) => line.match(/^- \*\*(\w+)\*\*/)[1]);
  try {
    practice('review-writes-rule', '--out', out('rule'), '--run');
    assert.deepEqual(fs.readdirSync(path.join(out('rule'), 'loop-lessons')), ['P001-保存前没有检查空输入.md']);
    assert.match(fs.readFileSync(path.join(out('rule'), 'loop-lessons', 'P001-保存前没有检查空输入.md'), 'utf8'),
      /\n出处: P1 一档第 1 次审查 · practice-reviewer（practice-model-reviewer） · \.loop\/runs\/P1\/[^\n]+\/final\.md\n/);
    assert.match(practice('continue', '--out', out('rule'), '--to-end'), /全部完成/);
    assert.match(fixtureGit(out('rule'), '-c', 'core.quotePath=false', 'show', '--name-only', '--format=', 'HEAD'), /^loop-lessons\/P001-保存前没有检查空输入\.md$/m);
    const report = runCliText(['report'], out('rule'));
    assert.match(report, /- 这次新加：P001「保存前没有检查空输入」（P1 · practice-reviewer 审查写的）/);
    assert.match(report, /- 每包用了哪几条：P1 用了 P001/);
    runCli(['evidence', '--repo', out('rule')]);
    assert.doesNotMatch(fs.readFileSync(path.join(out('rule'), '.loop', 'evidence.md'), 'utf8'), /审完又改过/);

    practice('verify-fail-no-card', '--out', out('verify'), '--run');
    assert.match(practice('events', '--out', out('verify'), '--types', 'verify_recorded'), /测试 没过[\s\S]*测试 通过/);
    assert.equal(runCli(['lesson', 'list', '--repo', out('verify')]).project_notice, '本项目还没有卡片');

    practice('lesson-cap', '--out', out('cap'), '--run');
    assert.deepEqual(cardsIn(brief(runCli(['dispatch', '--dry-run', '--repo', out('cap')]))), ['P001', 'P004', 'P003', 'P002', 'P007']);

    practice('tool-cards', '--out', out('tools'), '--run');
    const runs = path.join(out('tools'), '.loop', 'runs', 'P1');
    const [implementRun] = fs.readdirSync(runs).filter((name) => name.includes('implement'));
    const toolsBrief = fs.readFileSync(path.join(runs, implementRun, 'task.md'), 'utf8');
    assert.deepEqual(cardsIn(toolsBrief), ['P001']);
    // A plan without core ideas gives a brief without that section.
    assert.doesNotMatch(toolsBrief, /核心想法/);

    practice('core-ideas', '--out', out('ideas'), '--run');
    const ideaRuns = path.join(out('ideas'), '.loop', 'runs', 'P1');
    const [ideaRun] = fs.readdirSync(ideaRuns).filter((name) => name.includes('implement'));
    assert.match(fs.readFileSync(path.join(ideaRuns, ideaRun, 'task.md'), 'utf8'), /## 核心想法（别做反）\n这是用户定的，这件事最要紧的几条。\n\n1\. 错题本只记「下次怎么做」。\n[\s\S]*4\. 不自动销账：规矩一直有效，直到有人停用。\n\n## Package Specification/);
    assert.match(brief(runCli(['dispatch', '--stage', 'review', '--dry-run', '--repo', out('ideas')])), /4\. 不自动销账：规矩一直有效，直到有人停用。\n\n改动跟哪条对着干，就当普通问题报/);
    assert.deepEqual(cardsIn(brief(runCli(['dispatch', '--stage', 'review', '--dry-run', '--repo', out('tools')]))), ['P002']);
    assert.match(practice('events', '--out', out('tools'), '--types', 'dispatch_started'), /用了卡片 P001/);

    const share = practice('shared-needs-ok', '--out', out('share'), '--run');
    assert.match(share, /不带原话就共用：被拒绝（[^\n]*要附上人的原话/);
    assert.match(share, /带上原话再共用：成功，换成 S001/);
    assert.match(share, /loop-lessons\/ 里还剩 0 张卡片/);
    assert.deepEqual(fs.readdirSync(path.join(out('share'), 'vault', '错题本')), ['S001-练习执行者不能跑命令.md']);
    assert.match(fs.readFileSync(path.join(out('share'), 'vault', '错题本', 'S001-练习执行者不能跑命令.md'), 'utf8'), /你的原话: 同意 P001 共用/);
    assert.equal(fs.existsSync(path.join(out('share'), 'home', 'lessons')), false);

    // A trade-off stops the loop; another way is built and reviewed again without a repair charge.
    const choiceRun = practice('choice-needed', '--out', out('choice'), '--run');
    assert.match(choiceRun, /派审查（一档第 1 次）：审查员提了要你定的取舍，停下[\s\S]*—— 停下了：要你定：删掉开工方案后，有放弃包的房子算不算完工/);
    const choiceRuns = path.join(out('choice'), '.loop', 'runs', 'P1');
    const [firstReview] = fs.readdirSync(choiceRuns).filter((name) => name.includes('review')).sort();
    assert.match(fs.readFileSync(path.join(choiceRuns, firstReview, 'task.md'), 'utf8'), /是取舍，不是毛病：不要写进 `findings`，写进 `choices`/);
    const asked = runCli(['status', '--format', 'shell', '--repo', out('choice')]).question;
    assert.deepEqual([asked.kind, asked.options.map(({ id }) => id), asked.recommended], ['CHOICE_NEEDED', ['a', 'b', 'other'], 'a']);
    runCli(['answer', '--question', asked.id, '--option', 'b', '--text', '放弃的包也得有个交代', '--repo', out('choice')]);
    assert.match(practice('continue', '--out', out('choice')), /派审查（一档第 2 次）：通过，可以提交[\s\S]*全部完成/);
    const choiceReport = runCliText(['report'], out('choice'));
    assert.match(choiceReport, /- P1 问过你 1 条取舍：「删掉开工方案后，有放弃包的房子算不算完工」你选「不算完工：要先把放弃的包处理掉」/);
    assert.match(choiceReport, /\| P1 \| 已提交 \| 0 \| 一档审 2 次，二档审 0 次 \|/);
    runCli(['evidence', '--repo', out('choice')]);
    assert.match(fs.readFileSync(path.join(out('choice'), '.loop', 'evidence.md'), 'utf8'), /\| P1 \| 第 1 次 \| 删掉开工方案后，有放弃包的房子算不算完工 \| 不算完工：要先把放弃的包处理掉 \| 放弃的包也得有个交代 \|/);

    assert.match(practice('prior-verdict-missing', '--out', out('prior'), '--run'),
      /审查报告无效，没记：prior: 漏了「日志里没写第几次开发」的结论/);
    assert.match(runCliText(['report'], out('prior')), /\| P1 \| 审查中 \| 1 \| 一档审 1 次，二档审 0 次 \|/);
    assert.match(practice('continue', '--out', out('prior')), /全部完成/);
    assert.match(fs.readFileSync(path.join(out('prior'), '.loop', 'tech-debt.md'), 'utf8'), /日志里没写第几次开发.*已修（P1 一档第 2 次审查确认）/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('practice scenarios for batch 2 stop where VERIFY.md says', () => {
  const root = makeTempDir('grow-loop-practice2-');
  const practice = (...args) => execFileSync(process.execPath, [path.join(PKG_ROOT, 'scripts', 'practice.mjs'), ...args], { encoding: 'utf8' });
  const out = (name) => path.join(root, name);
  const brief = (result) => fs.readFileSync(path.join(result.run_dir, 'task.md'), 'utf8');
  try {
    practice('self-review', '--out', out('self'), '--run');
    for (const [name, expected] of [['missing-evidence', 'EVIDENCE_INCOMPLETE'], ['verify-fail-no-card', 'CHECK_VERIFICATION']]) {
      const dir = out('auto-' + name);
      practice(name, '--out', dir);
      runCli(['next'], dir);
      runCli(['dispatch', '--dry-run'], dir);
      const receipt = runCli(['run-pack', '--pack', 'P1'], dir);
      assert.equal(receipt.action, expected, JSON.stringify(receipt));
      assert.deepEqual(receipt.steps.map(step => step.stage), ['implement', 'verify']);
      if (name === 'missing-evidence') assert.deepEqual(receipt.missing, ['AC2']);
    }
    assert.match(practice('events', '--out', out('self'), '--types', 'review_report_invalid'), /审查报告无效|review_report_invalid/);
    assert.match(runCliText(['report'], out('self')), /\| P1 \| 审查中 \| 0 \| 一档审 0 次，二档审 0 次 \|/);

    assert.match(practice('reviewer-no-model', '--out', out('nomodel'), '--run'), /审查员「practice-reviewer」没在配置里登记模型/);

    practice('acceptance-in-review', '--out', out('air'), '--run');
    const review = brief(runCli(['dispatch', '--stage', 'review', '--dry-run', '--repo', out('air')]));
    assert.match(review, /## 验收标准（逐条给结论）\n\n- 项目说明书：仓库根目录的 `VERIFY\.md`/);
    assert.equal((review.match(/^ {2}- 要的证据：/gm) ?? []).length, 3);

    assert.match(practice('review-missing-ac', '--out', out('miss'), '--run'), /漏了 AC3 的结论/);

    practice('missing-evidence', '--out', out('me'), '--run');
    assert.match(runCli(['status', '--format', 'shell', '--repo', out('me')]).now.next_command, /record evidence --note-file/);

    practice('acceptance-in-review', '--out', out('end'), '--run', '--to-end');
    runCli(['evidence', '--repo', out('end')]);
    const table = fs.readFileSync(path.join(out('end'), '.loop', 'evidence.md'), 'utf8').split('### 8. 验收对照表')[1];
    assert.equal((table.match(/^\| AC\d · .* \| {2}\|$/gm) ?? []).length, 3);

    practice('withdraw-finding', '--out', out('wd'), '--run');
    assert.match(runCliFailure(['review', 'withdraw', '--finding', '2', '--missing-locator', '--reason', '文件不存在', '--repo', out('wd')]).stderr,
      /这个文件存在，不能用这个理由撤：src\/app\.txt/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('tool reports are told from test output, and the quote keeps the detailed line', () => {
  assert.equal(reportsToolProblem(JSON.stringify({ type: 'test:fail', data: { name: 'adds' } }), ''), false);
  assert.equal(reportsToolProblem(JSON.stringify({ type: 'turn.failed', error: { message: 'stream disconnected' } }), ''), true);
  assert.equal(reportsToolProblem('', JSON.stringify({ status: 'process_error' })), true);
  assert.equal(classifyInfraError(3, JSON.stringify({ type: 'thread.started', thread_id: 't' }), JSON.stringify({ status: 'process_error' }), false), 'INFRA_TOOL_REPORTED');
  assert.equal(describeToolFailure(JSON.stringify({ status: 'process_error' }), 'Error: EACCES: permission denied, open app.txt\n    at x (y.js:1)', 1),
    'status: process_error；Error: EACCES: permission denied, open app.txt');
  assert.equal(describeToolFailure(JSON.stringify({ status: 'process_error', message: '磁盘已满' }), JSON.stringify({ status: 'process_error' }), 3),
    'status: process_error；message: 磁盘已满');
});

test('the reviewed content is compared in a new repository and keeps files staged past .gitignore', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt', '.env.example', '.gitignore'] }]);
  const cli = (...args) => runCli(args, repoDir);
  try {
    fixtureGit(repoDir, 'init');
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.loop/\n.env.*\n');
    cli('next');
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'reviewed\n');
    fs.writeFileSync(path.join(repoDir, '.env.example'), 'KEY=\n');
    fixtureGit(repoDir, 'add', '-f', '.env.example');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('pass'));
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'changed after the review\n');
    fixtureCommit(repoDir, 'first commit', '.gitignore', 'app.txt', '.env.example');
    cli('record', 'commit', '--from-git');
    assert.deepEqual(readJsonSafe(ctx.paths.statePath).packs.W.passed_by.changed_after_review, ['app.txt']);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a failure summary redacts the quoted part on its own', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt'] }], {
    verification: { commands: [] }, redaction: { extra_patterns: ['^fixture-private-id-42$'] }
  });
  const mock = path.join(repoDir, 'mock-agent.cjs');
  try {
    fs.writeFileSync(mock, [
      "if (process.argv.includes('--version')) { console.log('mock 1.0'); process.exit(0); }",
      "console.log('fixture-private-id-42'); process.exit(1);"
    ].join('\n'));
    ctx.config.executors['tier1-cli'] = { kind: 'custom-cmd', executable: process.execPath, args: [mock], model: 'mock-model', pass_stdin: false };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    runCli(['next'], repoDir);
    const run = runCli(['dispatch'], repoDir);
    assert.equal(run.transition.outcome, 'repair_tier1');
    assert.ok(!fs.readFileSync(ctx.paths.statePath, 'utf8').includes('fixture-private-id-42'));
    assert.match(readEvents(ctx.paths.eventsPath).findLast(({ type }) => type === 'repair_scheduled').summary, /退出码 1：\[REDACTED/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('review results come only from a report by a reviewer whose kind and model are what the config says', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W' }], { review: { blocking_severities: [] } });
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  try {
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    assert.match(fail('record', 'review', '--verdict', 'pass').stderr, /审查结果要用审查报告登记/);
    assert.match(fail(...reviewArgs('pass'), '--executor-model', 'other-model').stderr, /登记的模型是 reviewer-mock-model，报告写的是 other-model/);
    ctx.config.executors.shouty = { kind: 'SELF', model: 'm' };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    assert.match(JSON.parse(fail(...reviewArgs('pass', [], 'shouty')).stdout).errors.join('\n'), /审查员不能是总控自己（「shouty」）/);
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.review_rounds, 0);
    // Even with no blocking severities configured, a criterion without evidence blocks.
    const result = cli(...reviewArgs('pass', [], 'reviewer-cli', [{ id: 'AC1', result: 'no_evidence', note: '没交' }]));
    assert.equal(result.outcome, 'evidence_incomplete');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.last_review.reviewer_model, 'reviewer-mock-model');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('criteria without an ID are numbered after the ones that have one', () => {
  assert.deepEqual(packAcceptance({ acceptance_criteria: ['AC2 · 检查回执', '检查错误提示', '检查日志'] }).map(({ id }) => id), ['AC2', 'AC1', 'AC3']);
});

test('withdrawal evidence must come from this package and cannot use a file the package deleted', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['src/app.txt', 'src/old.txt'] }], { budgets: { tier1_max_repairs: 0, tier2_max_repairs: 0 } });
  const cli = (...args) => runCli(args, repoDir);
  const fail = (...args) => runCliFailure(args, repoDir);
  const quote = path.join(REVIEW_REPORTS, 'quote.txt');
  try {
    fixtureGit(repoDir, 'init');
    fs.mkdirSync(path.join(repoDir, 'src'));
    fs.mkdirSync(path.join(repoDir, 'docs'));
    for (const file of ['src/app.txt', 'src/old.txt', 'docs/local.txt']) fs.writeFileSync(path.join(repoDir, file), 'v1\n');
    fixtureCommit(repoDir, 'init', 'src/app.txt', 'src/old.txt', 'docs/local.txt');
    fs.appendFileSync(path.join(repoDir, 'docs/local.txt'), 'left over from earlier\n');
    cli('next');
    fs.appendFileSync(path.join(repoDir, 'src/app.txt'), '++counter;\n');
    fs.rmSync(path.join(repoDir, 'src/old.txt'));
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('fail', [
      { severity: 'HIGH', title: 'old.txt still needed', locator: 'src/old.txt:2-6' },
      { severity: 'HIGH', title: 'counter never increments', locator: 'src/app.txt' },
      { severity: 'HIGH', title: 'ghost file', locator: 'src/ghost.txt' }
    ], 'reviewer-cli'));
    // No repair budget: the review stops at the repair cap, where withdrawal is still allowed.
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.gate.reason, 'BUDGET_EXCEEDED');
    const withdraw = (...args) => ['review', 'withdraw', ...args, '--reason', '审错了'];
    assert.match(fail(...withdraw('--finding', '1', '--missing-locator')).stderr, /这个文件开工时还在，是本包删掉的/);
    fs.writeFileSync(quote, 'left over from earlier\n');
    assert.match(fail(...withdraw('--finding', '2', '--diff-quote', quote)).stderr, /不在本包的改动里/);
    fs.writeFileSync(quote, '++counter;\n');
    assert.equal(cli(...withdraw('--finding', '2', '--diff-quote', quote)).remaining, 2);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('withdrawing every finding keeps the reviewed version and settles in-round debt as a pass', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['src/app.txt'] }]);
  const cli = (...args) => runCli(args, repoDir);
  try {
    fixtureGit(repoDir, 'init');
    fs.mkdirSync(path.join(repoDir, 'src'));
    fs.writeFileSync(path.join(repoDir, 'src/app.txt'), 'v1\n');
    fixtureCommit(repoDir, 'init', 'src/app.txt');
    cli('next');
    fs.writeFileSync(path.join(repoDir, 'src/app.txt'), 'v2\n');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('fail', [{ severity: 'HIGH', title: 'real issue', locator: 'src/app.txt' }, { severity: 'MEDIUM', title: 'tidy names' }]));
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    // Round two says the MEDIUM is fixed and reports only a wrong HIGH.
    cli(...reviewArgs('fail', [{ severity: 'HIGH', title: 'ghost', locator: 'src/ghost.txt' }], 'reviewer-cli', undefined,
      [{ title: 'real issue', result: 'fixed' }, { title: 'tidy names', result: 'fixed' }]));
    fs.writeFileSync(path.join(repoDir, 'src/app.txt'), 'edited after the review\n');
    assert.equal(cli('review', 'withdraw', '--finding', '1', '--missing-locator', '--reason', '文件不存在').outcome, 'review_passed');
    assert.deepEqual(readJsonSafe(ctx.paths.techDebtJsonPath).items.map(({ finding, status }) => [finding.title, status]), [['tidy names', 'FIXED']]);
    fixtureCommit(repoDir, 'W', 'src/app.txt');
    cli('record', 'commit', '--from-git');
    assert.deepEqual(readJsonSafe(ctx.paths.statePath).packs.W.passed_by.changed_after_review, ['src/app.txt']);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('the reviewer stop offers only its own choices and lets a config without review go to commit', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W' }], { routing: { tier1: 'tier1-cli', tier2: 'tier2-cli', reviewer: 'self' } });
  const cli = (...args) => runCli(args, repoDir);
  try {
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    assert.equal(cli('next').gate.reason, 'REVIEWER_INVALID');
    assert.match(runCliFailure(['resume', '--action', 'commit', '--decision', '先这样'], repoDir).stderr, /审查员对不上时只能选/);
    ctx.config.review.mode = 'none';
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    const resumed = cli('resume', '--action', 'retry', '--decision', '只有一个 AI');
    assert.deepEqual([resumed.outcome, resumed.review_skipped], ['ready_to_commit', true]);
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.passed_by.kind, 'no_review');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('the acceptance table does not pair new evidence with an older review', () => {
  const { repoDir, ctx } = setupCtx([ACCEPTANCE_PACK]);
  const cli = (...args) => runCli(args, repoDir);
  try {
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    const report = path.join(REVIEW_REPORTS, 'older.md');
    fs.writeFileSync(report, reviewMarkdown('fail', [{ severity: 'HIGH', title: 'other issue' }], acceptanceResults([])));
    cli('record', 'review', '--report', report, '--reviewer', 'reviewer-cli');
    cli('record', 'implement', '--passed');
    cli('evidence');
    const section = fs.readFileSync(ctx.paths.evidenceMdPath, 'utf8').split('### 8. 验收对照表')[1];
    assert.match(section, /\| AC1 · 运行 npm test，最后一行是 ok \| 执行者交、审查员核对 \| 没写 \| 这一版还没审 \| {2}\|/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a reviewer entry without a kind is the coordinator, a repeated ID is renumbered, and undo data is redacted', () => {
  assert.deepEqual(packAcceptance({ acceptance_criteria: ['AC1 · 标题', 'AC1 · 导航', '回执'] }).map(({ id }) => id), ['AC1', 'AC2', 'AC3']);
  const { repoDir, ctx } = setupCtx([{ id: 'W' }], { redaction: { extra_patterns: ['example-password-value'] } });
  const cli = (...args) => runCli(args, repoDir);
  try {
    ctx.config.executors.kindless = { model: 'm' };
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    assert.match(JSON.parse(runCliFailure(reviewArgs('pass', [], 'kindless'), repoDir).stdout).errors.join('\n'), /审查员不能是总控自己（「kindless」）/);
    cli(...reviewArgs('fail', [{ severity: 'HIGH', title: 'real' }, { severity: 'MEDIUM', title: 'tidy', detail: 'password=example-password-value' }]));
    assert.ok(!fs.readFileSync(ctx.paths.statePath, 'utf8').includes('example-password-value'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('switching to a qualifying reviewer still reviews after review.mode is set to none', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W' }], { routing: { tier1: 'tier1-cli', tier2: 'tier2-cli', reviewer: 'self' } });
  const cli = (...args) => runCli(args, repoDir);
  try {
    cli('next');
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli('next');
    ctx.config.review.mode = 'none';
    writeJsonAtomic(ctx.paths.configPath, ctx.config);
    assert.equal(cli('resume', '--action', 'switch_instance', '--instance', 'reviewer-cli', '--decision', '换审查员').outcome, 'switched_instance');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.status, 'REVIEW');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('withdrawal handles paths with spaces and files that were present but untracked at the start', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['src/app file.txt', 'src/draft.txt'] }]);
  const cli = (...args) => runCli(args, repoDir);
  const quote = path.join(REVIEW_REPORTS, 'space-quote.txt');
  try {
    fixtureGit(repoDir, 'init');
    fs.mkdirSync(path.join(repoDir, 'src'));
    fs.writeFileSync(path.join(repoDir, 'src/app file.txt'), 'v1\n');
    fixtureCommit(repoDir, 'init', 'src/app file.txt');
    fs.writeFileSync(path.join(repoDir, 'src/draft.txt'), 'untracked before the start\n');
    cli('next');
    fs.appendFileSync(path.join(repoDir, 'src/app file.txt'), 'handles retries\n');
    fs.rmSync(path.join(repoDir, 'src/draft.txt'));
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('fail', [
      { severity: 'HIGH', title: 'draft still needed', locator: 'src/draft.txt' },
      { severity: 'HIGH', title: 'no retries', locator: 'src/app file.txt' }
    ]));
    assert.match(runCliFailure(['review', 'withdraw', '--finding', '1', '--missing-locator', '--reason', 'x'], repoDir).stderr, /开工时还在，是本包删掉的/);
    fs.writeFileSync(quote, 'handles retries\n');
    assert.equal(cli('review', 'withdraw', '--finding', '2', '--diff-quote', quote, '--reason', '已经处理重试').remaining, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a same-size edit that keeps the old file time is still what the reviewer saw', () => {
  const { repoDir, ctx } = setupCtx([{ id: 'W', scope_files: ['app.txt'] }]);
  const cli = (...args) => runCli(args, repoDir);
  try {
    fixtureGit(repoDir, 'init');
    const file = path.join(repoDir, 'app.txt');
    fs.writeFileSync(file, 'v1\n');
    fixtureCommit(repoDir, 'init', 'app.txt');
    const { atime, mtime } = fs.statSync(file);
    cli('next');
    // Same length and the same file time: Git's stat check alone would call it unchanged.
    fs.writeFileSync(file, 'v2\n');
    fs.utimesSync(file, atime, mtime);
    cli('record', 'implement', '--passed');
    cli('record', 'verify', '--passed', '--allow-self-report');
    cli(...reviewArgs('pass'));
    // Only after review, make the fixture's real index see v2 even if Git trusts the cached stat.
    fixtureGit(repoDir, 'add', '--renormalize', '--', 'app.txt');
    fixtureCommit(repoDir, 'W', 'app.txt');
    cli('record', 'commit', '--from-git');
    assert.equal(readJsonSafe(ctx.paths.statePath).packs.W.passed_by.changed_after_review, undefined);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('the closest known AI tool above the caller names the host, through shells, helpers and Node scripts', () => {
  const chain = (...above) => [
    { pid: 90, ppid: 80, name: 'node.exe', command: 'node check.mjs' },
    { pid: 80, ppid: 70, name: 'pwsh.exe' },
    ...above.map((row, i) => ({ pid: 70 - i * 10, ppid: 60 - i * 10, command: '', ...row }))
  ];
  assert.equal(nearestAiTool(chain({ name: 'language_server.exe' }, { name: 'Antigravity.exe' }), 90), 'agy');
  assert.equal(nearestAiTool(chain({ name: '/opt/grok' }), 90), 'grok');
  assert.equal(nearestAiTool(chain({ name: 'Cursor.exe' }), 90), 'cursor');
  assert.equal(nearestAiTool(chain(
    { name: 'node.exe', command: String.raw`node C:\npm\node_modules\@deepseek-ai\dsh\lib\bin.js` }, { name: 'claude.exe' }
  ), 90), 'dsh');
  assert.equal(nearestAiTool(chain({ name: 'claude.exe' }, { name: 'Antigravity.exe' }), 90), 'claude');
  assert.equal(nearestAiTool(chain({ name: 'node', command: 'node /srv/other/app.js' }, { name: 'explorer.exe' }), 90), null);
});

test('one session signal names the host; none or several fall back to the process chain', async (t) => {
  const keys = ['CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'DSH_SESSION_ID', 'DSH_SHELL', 'GROK_SESSION_ID', 'PATH'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  });
  for (const key of keys) delete process.env[key];
  const table = (name, command = '') => async () => [
    { pid: process.pid, ppid: 50, name: 'node' }, { pid: 50, ppid: 1, name, command }
  ];
  const host = async (options) => (await identifyHost(options)).host;
  assert.deepEqual(await host({ loadProcessTable: table('Antigravity.exe') }),
    { tool: 'agy', source: 'parent_process', signals: [], instance_id: 'self', model: null, model_source: 'unknown' });
  assert.equal((await host({ loadProcessTable: table('explorer.exe') })).source, 'unknown');
  assert.equal((await host({ loadProcessTable: async () => { throw new Error('denied'); } })).tool, null);
  assert.equal((await host({ host: 'codex', loadProcessTable: table('Antigravity.exe') })).source, 'explicit');
  process.env.CLAUDECODE = '1';
  assert.equal((await host({ loadProcessTable: table('Antigravity.exe') })).source, 'environment');
  // DSH started inside a Claude Code terminal inherits CLAUDECODE.
  process.env.DSH_SESSION_ID = 'dsh-session';
  assert.equal((await host({ loadProcessTable: table('node', 'node /usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js') })).tool, 'dsh');

  // Cursor hosts but is not a local reviewer, so no candidate is excluded as the current tool.
  delete process.env.CLAUDECODE;
  delete process.env.DSH_SESSION_ID;
  const report = await probeLocalReview({ loadProcessTable: table('Cursor.exe') });
  assert.equal(report.host.tool, 'cursor');
  assert.ok(report.tools.every(entry => entry.detection_only
    ? entry.found && entry.cli_status === 'unchecked' && !report.candidates.includes(entry.tool)
    : entry.excluded === 'not_found'));
  assert.equal((await host({ host: 'kimi-cli' })).tool, 'kimi');
  assert.equal((await host({ loadProcessTable: table('ZCode.exe') })).tool, 'zcode');

  // Local metadata can advertise an unknown tool, never grant it reviewer credentials.
  const home = makeTempDir('grow-inventory-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const win = process.platform === 'win32';
  const exe = name => path.join(bin, name + (win ? '.cmd' : ''));
  for (const name of ['novel-acp', 'arbitrary', 'fresh', 'helper']) {
    fs.writeFileSync(exe(name), '', { mode: 0o755 });
  }
  const manifest = path.join(win ? bin : path.join(home, 'lib'), 'node_modules', '@sample', 'fresh');
  fs.mkdirSync(manifest, { recursive: true });
  fs.writeFileSync(path.join(manifest, 'entry.js'), '');
  writeJsonAtomic(path.join(manifest, 'package.json'), {
    name: '@sample/fresh', description: 'A coding agent CLI', bin: { fresh: 'entry.js' }
  });
  const client = path.join(home, '.jetbrains', 'acp.json');
  writeJsonAtomic(client, { agent_servers: {
    custom: { command: exe('arbitrary'), args: ['never-print-arguments'], env: { DATA: 'never-print-vars' } },
    gone: { command: 'missing-acp' }, duplicate: { command: exe('novel-acp') }
  } });
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home, PATH: bin };
  const scan = (...args) => JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'probe', '--local', ...args], {
    encoding: 'utf8', env
  }));
  const detected = scan('--host', 'cursor');
  assert.equal(detected.tools.find(t => t.tool === 'arbitrary').detection_only, 'acp');
  assert.equal(detected.tools.find(t => t.tool === 'fresh').detection_only, 'package');
  assert.equal(detected.tools.filter(t => t.tool === 'novel-acp').length, 1);
  assert.equal(detected.tools.some(t => ['helper', 'missing-acp'].includes(t.tool)), false);
  assert.equal(detected.candidates.length, 0);
  assert.ok(detected.tools.filter(t => t.adapter === null).every(t => t.cli_status === 'unchecked'));
  assert.doesNotMatch(JSON.stringify(detected), /never-print|grow-inventory/);
  assert.equal(scan('--host', 'fresh').tools.find(t => t.tool === 'fresh').excluded, 'current_host');
  assert.equal(scan('--host', 'cursor', '--reviewer', 'fresh', '--request', 'check').reason, 'detection_only');
  fs.renameSync(client, client + '.disabled');
  assert.equal(scan('--host', 'cursor').tools.find(t => t.tool === 'novel-acp').detection_only, 'name');
  fs.renameSync(exe('fresh'), exe('renamed'));
  assert.equal(scan('--host', 'cursor').tools.some(t => t.tool === 'fresh'), false);
});

test('a reviewer registered with model "default" runs without --model and names no model to compare', () => {
  for (const adapter of [codexAdapter, getAdapter('claude')]) {
    const built = (model) => adapter.buildArgs({ executable: 'cli', model }, { repoDir: '/repo', runDir: '/run', readOnly: true }).args;
    assert.equal(built('default').includes('--model'), false);
    assert.equal(built('m')[built('m').indexOf('--model') + 1], 'm');
  }
  assert.equal(reviewerConfigProblem('reviewer', { kind: 'codex', model: 'default' }), null);
  const entry = { tool: 'codex', adapter: 'codex', excluded: null, auth_status: 'verified_by_cli', adapter_read_only: true };
  const decide = (hostModel, reviewerModel) => localReviewDecision(
    { tool: 'claude', model: hostModel }, [entry], { request: 'r', reviewer: 'codex', reviewerModel }, []
  );
  assert.equal(decide('default', 'default').action, 'selected');
  assert.equal(decide('fable', 'default').selection.model_comparison, 'unknown');
  assert.equal(decide('fable', 'gpt-6').selection.model_comparison, 'different_labels');
});

test('codex lists the models of its own picker, most recommended first, without running one', async () => {
  const dir = makeTempDir('grow-loop-models-');
  try {
    const catalog = { models: [
      { slug: 'second', visibility: 'list', priority: 2 },
      { slug: 'hidden', visibility: 'hide', priority: 0, description: 'x'.repeat(300 * 1024) },
      { slug: 'first', visibility: 'list', priority: 1 },
      { slug: 'bad slug', visibility: 'list', priority: 3 }
    ] };
    const mock = path.join(dir, 'codex.mjs');
    fs.writeFileSync(mock, `
      const args = process.argv.slice(2);
      if (args.join(' ') !== 'debug models') process.exit(2);
      console.log(${JSON.stringify(JSON.stringify(catalog, null, 2))});
    `);
    // Pretty-printed and over 256 KB, as the real catalog is.
    assert.deepEqual(await codexAdapter.listModels({ executable: process.execPath, prefix_args: [mock] }), ['first', 'second']);
    const broken = path.join(dir, 'broken.mjs');
    fs.writeFileSync(broken, 'process.exit(1);');
    assert.equal(await codexAdapter.listModels({ executable: process.execPath, prefix_args: [broken] }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
