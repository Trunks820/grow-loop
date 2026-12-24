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
const FINDING_WITH_RULE = { ...FINDING_SAVE, rule: '下次保存前先检查输入是不是空的' };
// A trade-off in the shape of the town W09 one: both ways make sense, and only the human knows which is wanted.
const CHOICE_DONE = {
  title: '删掉开工方案后，有放弃包的房子算不算完工',
  detail: '现在算完工。也可以要求先把放弃的包处理掉才算。两种都说得通，要看你想要哪种。',
  options: [{ id: 'a', label: '算完工：放弃的包不再做了' }, { id: 'b', label: '不算完工：要先把放弃的包处理掉' }],
  current: 'a',
  recommended: 'a'
};
const FINDING_IN_ROUND = { severity: 'LOW', title: '日志里没写第几次开发', locator: 'src/app.txt#log', detail: '出问题时对不上是哪一次。' };
// Cards put in the practice repository before it starts: [title, properties].
const card = (id, title, props) => [id, title, { 给谁: '[开发, 审查]', 出处: '练习场预先放的', ...props }];
const CAP_CARDS = [
  card('P001', '练习执行者的老规矩', { 工具: 'practice' }),
  card('P002', '改 src 先看整个目录', { 对得上文件: '[src/**]' }),
  card('P003', '改 app.txt 别删旧行', { 对得上文件: '[src/app.txt]' }),
  card('P004', 'src 下的文件都要以换行结尾', { 对得上文件: '[src/]' }),
  card('P005', '练习包先读说明书', { 对得上标签: '[practice]' }),
  card('P006', '练习包别改检查脚本', { 对得上标签: '[practice]' }),
  card('P007', '练习包写清第几次', { 对得上标签: '[practice]' })
];
const TOOL_CARDS = [
  card('P001', 'agy 不能跑命令', { 工具: 'agy' }),
  card('P002', 'codex 审查只读', { 工具: 'codex' }),
  card('P003', '改文档先看目录', { 对得上文件: '[docs/**]' })
];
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
    summary: '总控没派审查员，自己交了一份审查报告'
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
    summary: '执行者漏交 AC2 的证据，等待总控补证',
    implement: ['write-missing-evidence'],
    review: [pass({ acceptance: acceptance(['pass', 'no_evidence', 'pass']) }), pass()]
  },
  'review-writes-rule': {
    summary: '审查员给挡住的问题写了「下次怎么做」，变成一张卡片；停在派修复之前',
    review: [fail(FINDING_WITH_RULE), pass()],
    stop: 'repair'
  },
  'verify-fail-no-card': {
    summary: '第一次开发后测试没过，修好再审过；错题本里不记',
    implement: ['write-broken', 'write']
  },
  'lesson-cap': {
    summary: '预先放了 7 张都对得上的卡片，任务书只带 5 张；停在派开发之前',
    cards: CAP_CARDS,
    stop: 'implement'
  },
  'tool-cards': {
    summary: '开发用 agy、审查用 codex，工具卡只给对应的那个；停在派审查之前',
    cards: TOOL_CARDS,
    tools: { tier1: 'agy', tier2: 'agy', reviewer: 'codex' },
    stop: 'review'
  },
  'shared-needs-ok': {
    summary: '共用文件夹指到 vault/错题本；不带原话的共用被拒绝，带了才搬过去',
    share: true
  },
  'core-ideas': {
    summary: '方案带着 4 条核心想法，开发和审查任务书开头都有；停在派审查之前',
    coreIdeas: ['错题本只记「下次怎么做」。', '宁少勿滥：对不上的规矩比没有还糟。', '放在人看得见、改得了的地方。', '不自动销账：规矩一直有效，直到有人停用。'],
    stop: 'review'
  },
  'choice-needed': {
    summary: '审查员认为「删掉开工方案后算不算完工」要你定，停下问你；你选另一个做法后照着改一版再审',
    review: [pass({ choices: [CHOICE_DONE] }), pass()]
  },
  'prior-verdict-missing': {
    summary: '第二次审查只给了挡住那条的结论，漏了本轮一起修那条，报告被退回',
    review: [
      fail(FINDING_SAVE, FINDING_IN_ROUND),
      pass({ prior: [{ title: FINDING_SAVE.title, result: 'fixed' }] }),
      pass({ prior: [{ title: FINDING_SAVE.title, result: 'fixed' }, { title: FINDING_IN_ROUND.title, result: 'fixed' }] })
    ]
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

// Shared lesson cards and settings of a practice run stay in its own home folder.
function practiceHome(out) {
  return path.join(out, 'home');
}

function cli(out, ...args) {
  const result = spawnSync(process.execPath, [CLI, ...args, '--repo', out], {
    encoding: 'utf8', env: { ...process.env, GROW_LOOP_STATE_DIR: '.loop', GROW_LOOP_HOME: practiceHome(out) }
  });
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

function executor(out, model, tool = 'practice') {
  return {
    kind: 'custom-cmd', tool, label: '练习用假执行者', executable: process.execPath,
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
  // The check fails while the last line of src/app.txt says 坏了.
  fs.writeFileSync(path.join(out, 'check.mjs'), "import fs from 'node:fs';\nif (fs.readFileSync('src/app.txt', 'utf8').trimEnd().endsWith('坏了')) {\n  console.error('src/app.txt 最后一行是「坏了」');\n  process.exitCode = 1;\n}\n");
  if (scenario.cards) {
    fs.mkdirSync(path.join(out, 'loop-lessons'));
    for (const [id, title, props] of scenario.cards) {
      const head = ['---', `编号: ${id}`, '状态: 在用', ...Object.entries(props).map(([key, value]) => `${key}: ${value}`), '---'];
      fs.writeFileSync(path.join(out, 'loop-lessons', `${id}-${title}.md`), [...head, `# ${title}`, '', '## 要怎么做', `照「${title}」做。`, '', '## 为什么', '练习场预先放的卡片。', ''].join('\n'));
    }
  }
  fs.writeFileSync(path.join(out, 'VERIFY.md'), '# 怎么验证练习仓库\n\n- 测试：`node check.mjs`，退出码 0 算过。\n');
  git(out, 'init', '-q');
  git(out, 'config', 'user.name', 'grow-loop-practice');
  git(out, 'config', 'user.email', 'practice@example.invalid');
  git(out, 'config', 'commit.gpgsign', 'false');
  git(out, 'add', '.');
  git(out, 'commit', '-q', '-m', 'practice: start');

  const manifest = {
    project: `practice-${name}`,
    ...(scenario.coreIdeas && {
      core_ideas: { version: 1, confirmed: true, items: scenario.coreIdeas.map((text, index) => ({ id: `I${index + 1}`, text })), changes: [] }
    }),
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
  config.lessons = { ...config.lessons, project_dir: 'loop-lessons' };
  const tools = scenario.tools ?? {};
  // Keep the simulated reviewer separate from the developer, including its
  // executable identity. This entry point always uses the review script branch.
  const windows = process.platform === 'win32';
  const entry = path.join(practiceDir(out), windows ? 'review.cmd' : 'review');
  fs.writeFileSync(entry, windows ? '@echo off\r\n%* --review\r\n' : '#!/bin/sh\nexec "$@" --review\n',
    {mode: 0o755, flag: 'wx'});
  const reviewer = executor(out, scenario.reviewerModel === null ? null : 'practice-model-reviewer', tools.reviewer);
  reviewer.executable = entry;
  reviewer.args.unshift(process.execPath);
  reviewer.probe_args = [process.execPath, AGENT, '--version'];
  reviewer.read_only_args = [];
  config.executors = {
    self: { kind: 'self', label: '总控自己', model: 'practice-coordinator' },
    'practice-tier1': executor(out, 'practice-model-tier1', tools.tier1),
    'practice-tier2': executor(out, 'practice-model-tier2', tools.tier2),
    'practice-reviewer': reviewer
  };
  config.routing = { ...config.routing, tier1: 'practice-tier1', tier2: 'practice-tier2', reviewer: scenario.reviewer ?? 'practice-reviewer' };
  config.verification = { ...config.verification, commands: ['node check.mjs'], retry_once: false };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  say(`练习目录已搭好：${out}`);
  say(`关卡：${name} —— ${scenario.summary}`);
  say(`共用错题本在 ${practiceHome(out)}；自己跑 grow-loop 命令时先设 GROW_LOOP_HOME=${practiceHome(out)}`);
  if (scenario.share) shareScene(out);
}

// Point the shared folder somewhere else, then share a tool card first without and then with the human's words.
function shareScene(out) {
  const vault = path.join(out, 'vault', '错题本');
  fs.mkdirSync(practiceHome(out), { recursive: true });
  fs.writeFileSync(path.join(practiceHome(out), 'settings.json'), JSON.stringify({ shared_lessons_dir: vault }, null, 2));
  say(`设置文件把共用文件夹指到：${vault}`);
  const added = cli(out, 'lesson', 'add', '--title', '练习执行者不能跑命令', '--do', '只用读写文件的工具，命令留给 loop 跑',
    '--why', '练习执行者一跑命令就会被中止', '--tool', 'practice', '--human', '记住这个');
  say(`记一张带工具的卡片：${added.json?.card ? `${added.json.card.id}，建议共用` : added.stderr}`);
  const refused = cli(out, 'lesson', 'share', '--id', 'P001');
  say(`不带原话就共用：${refused.status === 0 ? '居然成功了' : `被拒绝（${refused.stderr.replace(/^Error:\s*/, '')}）`}`);
  const shared = cli(out, 'lesson', 'share', '--id', 'P001', '--human', '同意 P001 共用');
  say(`带上原话再共用：${shared.json?.card ? `成功，换成 ${shared.json.card.id}，放在 ${shared.json.card.path}` : shared.stderr}`);
  const left = fs.existsSync(path.join(out, 'loop-lessons')) ? fs.readdirSync(path.join(out, 'loop-lessons')).length : 0;
  say(`loop-lessons/ 里还剩 ${left} 张卡片`);
}

const OUTCOMES = {
  ready_for_verify: '做完了，等测试',
  ready_for_review: '通过，等审查',
  ready_to_commit: '通过，可以提交',
  review_passed: '通过，可以提交',
  evidence_incomplete: '等待总控补齐验收证据',
  repair_tier1: '没过，安排一档修复',
  repair_tier2: '没过，安排二档修复',
  escalated_tier2: '没过，升到二档修复',
  escalated_tier2_on_review_cap: '一档的审查次数用完，升到二档修复',
  review_report_invalid: '审查报告无效，没记',
  paused_infra_blocked: '工具遇到环境问题，停下',
  paused_budget_exceeded: '修复机会用完，停下',
  paused_review_cap_reached: '审查次数用完，停下',
  paused_executor_blocked: '执行者没做完，停下',
  paused_choice_needed: '审查员提了要你定的取舍，停下',
  choice_answered: '记下你的选择',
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
      if (stopAt === 'implement') {
        say(`按剧本停在派开发之前。看开发任务书：node bin/grow-loop.mjs dispatch --dry-run --repo "${out}"`);
        return;
      }
      const result = cli(out, 'dispatch');
      say(`派开发（${tierLabel}）：${describe(result)}`);
    } else if (phase === 'VERIFY') {
      const result = cli(out, 'verify');
      say(`跑测试：${describe(result)}`);
    } else if (phase === 'REVIEW') {
      if (status.now.reason === 'EVIDENCE_INCOMPLETE') {
        say(`请先补证：${status.now.next_command} --repo "${out}"`);
        return;
      }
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
      // Lesson cards go into the package's commit with the code.
      git(out, 'add', 'src/app.txt', ...(fs.existsSync(path.join(out, 'loop-lessons')) ? ['loop-lessons'] : []));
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
  dispatch_finished: '派单结束', resume_unavailable: '会话不可用',
  implement_completed: '开发完成', implement_blocked: '执行者没做完', verify_recorded: '测试', review_recorded: '审查',
  review_report_invalid: '审查报告无效', repair_scheduled: '安排修复', escalated_to_tier2: '升到二档',
  gate_paused: '停下', gate_resumed: '你的回答', infra_failure: '环境问题', pack_committed: '提交',
  stale_result_dropped: '丢弃旧结果', lesson_added: '记错题', lesson_removed: '删错题', lesson_disabled: '停用错题', lesson_shared: '共用错题'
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
    dispatch_started: () => `${event.stage === 'review' ? '审查' : '开发'} ${event.instance} 派单号 ${event.run_id} 用了卡片 ${(event.lessons_used ?? []).join('、') || '无'}`,
    dispatch_finished: () => `${event.stage === 'review' ? '审查' : '开发'} ${event.status} ${event.elapsed_seconds ?? '—'} 秒`,
    lesson_added: () => `${event.lesson_id} ${event.title ?? ''}`
  }[event.type];
  return `${(event.ts ?? '').slice(11, 19)} ${label}${details ? ' ' + details() : ''}`;
}

function showEvents(out, flags) {
  const file = path.join(out, '.loop', 'events.jsonl');
  const types = typeof flags.types === 'string' ? new Set(flags.types.split(',')) : null;
  // Keep dispatch telemetry out of the default decision history.
  const hidden = new Set(['dispatch_dry_run', 'dispatch_started', 'dispatch_finished', 'self_run_recorded', 'loop_initialized',
    'preflight_evaluated', 'log_retention_recorded', 'logs_delivered', 'logs_cleaned']);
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
