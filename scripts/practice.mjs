#!/usr/bin/env node
// 练习场：在一个空目录里搭好临时仓库和假执行者，按剧本把 grow-loop 的各种情况演一遍。
// 用法见 VERIFY.md。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(PKG_ROOT, 'bin', 'grow-loop.mjs');
const AGENT = path.join(PKG_ROOT, 'scripts', 'practice-agent.mjs');

const FINDING_SAVE = { severity: 'HIGH', title: '保存前没有检查空输入', locator: 'src/app.txt#save', detail: '空输入会写进文件。' };
const FINDING_NOTIFY = { severity: 'HIGH', title: '保存失败时没有提示', locator: 'src/app.txt#notify', detail: '失败后界面没有任何反馈。' };
const FINDING_MISSING_FILE = { severity: 'HIGH', title: 'src/legacy.txt 里的旧接口没删', locator: 'src/legacy.txt#oldApi', detail: '旧接口还在。' };
const FINDING_EXISTING_FILE = { severity: 'HIGH', title: 'src/app.txt 没写第一行', locator: 'src/app.txt', detail: '文件是空的。' };
const ACCEPTANCE = [
  'AC1 · 运行 node check.mjs，退出码 0',
  'AC2 · src/app.txt 多了一行"第 N 次开发"',
  'AC3 · 没有改 src/app.txt 以外的文件'
];
const fail = (...findings) => ({ verdict: 'fail', findings });
const pass = (extra = {}) => ({ verdict: 'pass', findings: [], ...extra });
const EVIDENCE = [['output'], ['file'], ['output']];
const acceptance = (results) => ACCEPTANCE.map((criterion, index) => ({
  id: criterion.split(' · ')[0], result: results[index] ?? 'pass', evidence: `执行者完成说明里 ${criterion.split(' · ')[0]} 那一行`
})).filter(({ result }) => result !== 'omit');

// Every scenario uses the same three criteria, so its reviews and evidence pack have them too.
const SCENARIOS = {
  'tier1-review-cap': {
    summary: '一档两次都审不过，升到二档后审过并提交',
    review: [fail(FINDING_SAVE), fail(FINDING_SAVE), pass()]
  },
  'tier2-review-cap': {
    summary: '一档两次、二档两次都审不过，停下问你',
    review: [fail(FINDING_SAVE), fail(FINDING_SAVE), fail(FINDING_SAVE, FINDING_NOTIFY), fail(FINDING_SAVE, FINDING_NOTIFY), pass()]
  },
  'tool-env-error': {
    summary: '执行工具第一次报"没权限"（permission_denied）',
    implement: ['env-error', 'write']
  },
  'tool-silent-exit': {
    summary: '执行工具第一次什么都不说就退出（退出码 3）',
    implement: ['silent', 'write']
  },
  'self-review': {
    summary: '审查员配成了总控自己（self），由总控交审查报告',
    reviewer: 'self'
  },
  'reviewer-no-model': {
    summary: '审查员没在配置里登记模型',
    reviewerModel: null
  },
  'withdraw-finding': {
    summary: '审查员报了两条挡住的问题，一条指向不存在的文件；停在派修复之前',
    review: [fail(FINDING_MISSING_FILE, FINDING_EXISTING_FILE), pass()],
    stop: 'repair'
  },
  'acceptance-in-review': {
    summary: '包里有 3 条验收；停在派审查之前，方便看审查任务书',
    stop: 'review'
  },
  'review-missing-ac': {
    summary: '审查员只给了 3 条验收里 2 条的结论',
    review: [pass({ acceptance: acceptance(['pass', 'pass', 'omit']) })]
  },
  'missing-evidence': {
    summary: '执行者漏交 AC2 的证据，审查员把 AC2 标成"没证据"；停在派修复之前',
    implement: ['write-missing-evidence', 'write'],
    review: [pass({ acceptance: acceptance(['pass', 'no_evidence', 'pass']) }), pass()],
    stop: 'repair'
  }
};

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const next = argv[index + 1];
    flags[token.slice(2)] = next === undefined || next.startsWith('--') ? true : (index++, next);
  }
  return { positionals, flags };
}

function say(line) {
  process.stdout.write(`${line}\n`);
}

function cli(out, ...args) {
  const result = spawnSync(process.execPath, [CLI, ...args, '--repo', out], { encoding: 'utf8', env: { ...process.env, GROW_LOOP_STATE_DIR: '' } });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // Not every command prints JSON.
  }
  return { status: result.status, json, stdout: result.stdout, stderr: result.stderr.trim() };
}

function git(out, ...args) {
  const result = spawnSync('git', args, { cwd: out, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${result.stderr.trim()}`);
  return result.stdout.trim();
}

function practiceDir(out) {
  return path.join(out, '.practice');
}

function readScenario(out) {
  const file = path.join(practiceDir(out), 'scenario.json');
  if (!fs.existsSync(file)) throw new Error(`${out} 不是练习目录。先运行 node scripts/practice.mjs <关卡> --out <空目录>。`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function executor(out, model) {
  return {
    kind: 'custom-cmd', label: '练习用假执行者', executable: process.execPath,
    ...(model && { model }),
    args: [AGENT, '--state', practiceDir(out), '--task', '{{task_file}}', '--run-dir', '{{run_dir}}'],
    read_only_args: ['--review'],
    pass_stdin: false,
    timeout_sec: 120
  };
}

function setup(name, out) {
  const scenario = SCENARIOS[name];
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`--out 要指向一个空目录：${out}`);
  fs.mkdirSync(path.join(out, 'src'), { recursive: true });
  fs.mkdirSync(practiceDir(out), { recursive: true });
  const script = {
    name,
    implement: scenario.implement ?? ['write'],
    review: scenario.review ?? [pass()],
    acceptance: ACCEPTANCE,
    stop: scenario.stop ?? null
  };
  fs.writeFileSync(path.join(practiceDir(out), 'scenario.json'), JSON.stringify(script, null, 2));
  fs.writeFileSync(path.join(out, '.gitignore'), '.loop/\n.practice/\n');
  fs.writeFileSync(path.join(out, 'src', 'app.txt'), '');
  fs.writeFileSync(path.join(out, 'check.mjs'), "import fs from 'node:fs';\nfs.accessSync('src/app.txt');\n");
  fs.writeFileSync(path.join(out, 'VERIFY.md'), '# 怎么验证练习仓库\n\n- 测试：`node check.mjs`，退出码 0 算过。\n');
  git(out, 'init', '-q');
  git(out, 'config', 'user.name', 'grow-loop-practice');
  git(out, 'config', 'user.email', 'practice@example.invalid');
  git(out, 'config', 'commit.gpgsign', 'false');
  git(out, 'add', '.');
  git(out, 'commit', '-q', '-m', 'practice: start');

  const manifest = {
    project: `practice-${name}`,
    packs: [{
      id: 'P1', title: scenario.summary, goal: '在 src/app.txt 加一行', scope_files: ['src/app.txt'],
      acceptance_criteria: ACCEPTANCE,
      acceptance_details: ACCEPTANCE.map((criterion, index) => ({ id: criterion.split(' · ')[0], evidence: EVIDENCE[index], checker: 'ai' })),
      risk: 'low', estimated_files: 1, tags: ['practice']
    }]
  };
  const manifestFile = path.join(practiceDir(out), 'manifest.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  const init = cli(out, 'init', '--manifest', manifestFile);
  if (init.status !== 0) throw new Error(`grow-loop init 失败：${init.stderr}`);
  const configPath = init.json.files.config;
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.executors = {
    self: { kind: 'self', label: '总控自己', model: 'practice-coordinator' },
    'practice-tier1': executor(out, 'practice-model-tier1'),
    'practice-tier2': executor(out, 'practice-model-tier2'),
    'practice-reviewer': executor(out, scenario.reviewerModel === null ? null : 'practice-model-reviewer')
  };
  config.routing = { ...config.routing, tier1: 'practice-tier1', tier2: 'practice-tier2', reviewer: scenario.reviewer ?? 'practice-reviewer' };
  config.verification = { ...config.verification, commands: ['node check.mjs'], retry_once: false };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  say(`练习目录已搭好：${out}`);
  say(`关卡：${name} —— ${scenario.summary}`);
}

const OUTCOMES = {
  ready_for_verify: '做完了，等测试',
  ready_for_review: '通过，等审查',
  ready_to_commit: '通过，可以提交',
  review_passed: '通过，可以提交',
  repair_tier1: '没过，安排一档修复',
  repair_tier2: '没过，安排二档修复',
  escalated_tier2: '没过，升到二档修复',
  escalated_tier2_on_review_cap: '一档的审查次数用完，升到二档修复',
  review_report_invalid: '审查报告无效，没记',
  paused_infra_blocked: '工具遇到环境问题，停下',
  paused_budget_exceeded: '修复机会用完，停下',
  paused_review_cap_reached: '审查次数用完，停下',
  paused_executor_blocked: '执行者没做完，停下',
  committed: '已登记',
  IMPLEMENT: '开工'
};

function describe(result) {
  const transition = result.json?.transition ?? result.json;
  if (!transition) return result.stderr || '没有输出';
  const text = OUTCOMES[transition.outcome] ?? transition.outcome ?? transition.action ?? '已记录';
  const errors = transition.errors?.length ? `：${transition.errors.join('；')}` : '';
  return `${text}${errors}`;
}

function printStop(out, question) {
  say('');
  say(`—— 停下了：${question.title}`);
  say(question.body);
  if (question.options.length) {
    say('选项：');
    for (const { id, label, needs_text: needsText } of question.options) say(`  ${id}：${label}${needsText ? '（要写原话）' : ''}`);
    say(`回答：node bin/grow-loop.mjs answer --question ${question.id} --option <选项> --text "<原话>" --repo "${out}"`);
    say(`然后：node scripts/practice.mjs continue --out "${out}"`);
  }
}

function selfReview(out, round) {
  const scenario = readScenario(out);
  const step = scenario.review[Math.min(round - 1, scenario.review.length - 1)];
  const file = path.join(practiceDir(out), `self-review-${round}.md`);
  const report = { verdict: step.verdict, summary: '总控自己审', findings: step.findings ?? [], ...(step.acceptance && { acceptance: step.acceptance }) };
  fs.writeFileSync(file, `VERDICT: ${step.verdict.toUpperCase()}\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`);
  return cli(out, 'record', 'review', '--report', file);
}

function drive(out, { toEnd = false, honorStop = true } = {}) {
  const scenario = readScenario(out);
  const stopAt = honorStop && !toEnd ? scenario.stop : null;
  for (let step = 0; step < 60; step++) {
    const status = cli(out, 'status', '--format', 'shell').json;
    if (status.question) {
      printStop(out, status.question);
      return;
    }
    if (status.loop_status === 'COMPLETED' || status.loop_status === 'ABORTED') {
      say(status.loop_status === 'COMPLETED' ? '全部完成。' : '流程已终止。');
      say(`看战报：node bin/grow-loop.mjs report --repo "${out}"`);
      return;
    }
    const pack = status.packs.find(({ id }) => id === status.now.pack_id);
    const tierLabel = pack?.tier === 'tier2' ? '二档' : '一档';
    const phase = status.now.phase;
    if (!pack || pack.status === 'PENDING') {
      const next = cli(out, 'next');
      say(`领下一步：${next.json?.pack_id ?? ''} ${OUTCOMES[next.json?.action] ?? next.json?.action ?? next.stderr}`);
    } else if (phase === 'IMPLEMENT') {
      if (stopAt === 'repair' && pack.review_rounds > 0) {
        say(`按剧本停在派修复之前。接着跑：node scripts/practice.mjs continue --out "${out}"`);
        return;
      }
      const result = cli(out, 'dispatch');
      say(`派开发（${tierLabel}）：${describe(result)}`);
    } else if (phase === 'VERIFY') {
      const result = cli(out, 'verify');
      say(`跑测试：${describe(result)}`);
    } else if (phase === 'REVIEW') {
      if (stopAt === 'review') {
        say(`按剧本停在派审查之前。看审查任务书：node bin/grow-loop.mjs dispatch --stage review --dry-run --repo "${out}"`);
        return;
      }
      const round = (pack.tier === 'tier2' ? pack.tier2_reviews : pack.tier1_reviews) + 1;
      const self = (scenario.name === 'self-review');
      const result = self ? selfReview(out, pack.review_rounds + 1) : cli(out, 'dispatch', '--stage', 'review');
      say(`派审查（${tierLabel}第 ${round} 次${self ? '，总控自己审' : ''}）：${describe(result)}`);
      if (result.json?.outcome === 'review_report_invalid' || result.json?.transition?.outcome === 'review_report_invalid' || result.status !== 0) {
        if (result.stderr) say(result.stderr);
        return;
      }
    } else if (phase === 'COMMIT') {
      git(out, 'add', 'src/app.txt');
      git(out, 'commit', '-q', '-m', `practice: ${pack.id}`);
      const result = cli(out, 'record', 'commit', '--from-git');
      say(`提交：${git(out, 'rev-parse', '--short', 'HEAD')}（${describe(result)}）`);
    } else {
      say(`没认出现在的阶段：${phase}`);
      return;
    }
  }
  say('跑了 60 步还没停，练习场自己停下。');
}

const EVENT_LABELS = {
  loop_initialized: '初始化', preflight_evaluated: '开工检查', dispatch_started: '派单', dispatch_dry_run: '预览任务书',
  implement_completed: '开发完成', implement_blocked: '执行者没做完', verify_recorded: '测试', review_recorded: '审查',
  review_report_invalid: '审查报告无效', repair_scheduled: '安排修复', escalated_to_tier2: '升到二档',
  gate_paused: '停下', gate_resumed: '你的回答', infra_failure: '环境问题', pack_committed: '提交',
  stale_result_dropped: '丢弃旧结果', lesson_added: '记错题'
};
const ACTION_WORDS = { repair: '再修一轮', commit: '允许提交', retry: '重试', abort: '终止', approve: '确认', continue: '接着写' };

function eventLine(event) {
  const label = EVENT_LABELS[event.type] ?? event.type;
  const tier = event.tier ? (event.tier === 'tier2' ? '二档' : '一档') : '';
  const details = {
    implement_completed: () => `${event.mode === 'repair' ? '（修复）' : ''}${tier} 派单号 ${event.run_id ?? '无'}`,
    verify_recorded: () => `${event.passed ? '通过' : '没过'} 开发派单号 ${event.implement_run_id ?? '无'}`,
    review_recorded: () => `${tier}第 ${event.tier_round ?? event.round} 次 ${event.verdict === 'PASS' ? '通过' : '没过'}，挡住 ${event.blocking_count} 条 审查员 ${event.reviewer} 开发派单号 ${event.implement_run_id ?? '无'}`,
    pack_committed: () => `${event.commit?.sha?.slice(0, 7) ?? ''} 开发派单号 ${event.implement_run_id ?? '无'}`,
    gate_paused: () => `${event.gate_reason}：${event.summary ?? ''}`,
    gate_resumed: () => `你选了${ACTION_WORDS[event.action] ?? event.action}${event.decision ? `：${event.decision}` : ''}`,
    repair_scheduled: () => `${tier}第 ${event.attempt} 次`,
    stale_result_dropped: () => `派单号 ${event.run_id}`,
    dispatch_started: () => `${event.stage === 'review' ? '审查' : '开发'} ${event.instance} 派单号 ${event.run_id}`
  }[event.type];
  return `${(event.ts ?? '').slice(11, 19)} ${label}${details ? ' ' + details() : ''}`;
}

function showEvents(out, flags) {
  const file = path.join(out, '.loop', 'events.jsonl');
  const types = typeof flags.types === 'string' ? new Set(flags.types.split(',')) : null;
  // Previews and dispatch starts are noise unless asked for by type.
  const hidden = new Set(['dispatch_dry_run', 'dispatch_started', 'self_run_recorded', 'loop_initialized', 'preflight_evaluated']);
  let events = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
    .filter((event) => types ? types.has(event.type) : !hidden.has(event.type));
  if (flags.last) events = events.slice(-Number(flags.last));
  for (const event of events) say(eventLine(event));
}

function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const [command] = positionals;
  if (!command || command === 'help' || flags.help) {
    say('用法：');
    say('  node scripts/practice.mjs list');
    say('  node scripts/practice.mjs <关卡> --out <空目录> [--run] [--to-end]');
    say('  node scripts/practice.mjs continue --out <目录> [--to-end]');
    say('  node scripts/practice.mjs events --out <目录> [--last N] [--types 类型1,类型2]');
    return;
  }
  if (command === 'list') {
    for (const [name, { summary }] of Object.entries(SCENARIOS)) say(`${name}  ${summary}`);
    return;
  }
  if (typeof flags.out !== 'string') throw new Error('请用 --out 指定目录。');
  const out = path.resolve(flags.out);
  if (command === 'continue') return drive(out, { toEnd: Boolean(flags['to-end']), honorStop: false });
  if (command === 'events') return showEvents(out, flags);
  if (!Object.hasOwn(SCENARIOS, command)) throw new Error(`没有这个关卡：${command}。运行 node scripts/practice.mjs list 看全部关卡。`);
  setup(command, out);
  if (flags.run) drive(out, { toEnd: Boolean(flags['to-end']) });
  else say(`往下跑：node scripts/practice.mjs continue --out "${out}"`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`[practice] ${error.message}\n`);
  process.exitCode = 1;
}
