#!/usr/bin/env node
// A scripted stand-in for an executor or reviewer, used by scripts/practice.mjs.
// Each call takes the next step of the scenario for its role; the last step repeats.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('practice-agent 1.0');
  process.exit(0);
}
const value = (flag) => args[args.indexOf(flag) + 1];
const stateDir = value('--state');
const role = args.includes('--review') ? 'review' : 'implement';
const scenario = JSON.parse(fs.readFileSync(path.join(stateDir, 'scenario.json'), 'utf8'));
const countersPath = path.join(stateDir, 'counters.json');
const counters = fs.existsSync(countersPath) ? JSON.parse(fs.readFileSync(countersPath, 'utf8')) : { implement: 0, review: 0 };
const index = counters[role]++;
fs.writeFileSync(countersPath, JSON.stringify(counters));
const steps = scenario[role];
const step = steps[Math.min(index, steps.length - 1)];
fs.appendFileSync(path.join(stateDir, 'tasks.log'), `${role} ${index + 1} ${value('--task')}\n`);

if (role === 'review') {
  // Without a scripted result for each criterion, the reviewer passes every one.
  const acceptance = step.acceptance ?? (scenario.acceptance ?? []).map((criterion) => ({
    id: criterion.split(' · ')[0], result: 'pass', evidence: '执行者完成说明里那一行，和 src/app.txt 对得上'
  }));
  // The brief's example lists the problems left from the last review. Without a scripted verdict, one
  // reported again is still open and the others are fixed.
  const example = fs.readFileSync(value('--task'), 'utf8').split(/\r?\n/).find((line) => line.startsWith('{ "verdict":'));
  const findings = step.findings ?? [];
  const reported = new Set(findings.map(({ title }) => title));
  const prior = step.prior ?? (example ? JSON.parse(example).prior ?? [] : [])
    .map(({ title }) => ({ title, result: reported.has(title) ? 'open' : 'fixed' }));
  const report = {
    verdict: step.verdict, summary: step.summary ?? `剧本第 ${index + 1} 次审查`, findings, acceptance,
    ...(prior.length && { prior }),
    ...(step.choices && { choices: step.choices })
  };
  console.log(`VERDICT: ${step.verdict.toUpperCase()}\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\``);
  process.exit(0);
}

if (step === 'env-error') {
  // The shape a wrapper CLI prints when its provider refuses the run.
  console.log(JSON.stringify({ provider: 'practice', status: 'starting' }));
  console.log(JSON.stringify({ provider: 'practice', task_accepted: false, status: 'provider_error', exit_code: 0, provider_errors: ['permission_denied'] }));
  process.exit(1);
}
if (step === 'silent') process.exit(3);

// write-broken leaves 坏了 as the last line, which fails check.mjs; the next write takes it out.
const app = path.join(process.cwd(), 'src', 'app.txt');
const kept = fs.readFileSync(app, 'utf8').split('\n').filter((line) => line && line !== '坏了');
fs.writeFileSync(app, [...kept, `第 ${index + 1} 次开发`, ...(step === 'write-broken' ? ['坏了'] : []), ''].join('\n'));
const evidence = (scenario.acceptance ?? [])
  .filter((_, number) => !(step === 'write-missing-evidence' && number === 1))
  .map((criterion) => `- ${criterion.split(' · ')[0]}：跑了 node check.mjs，输出为空、退出码 0；证据在 src/app.txt 第 ${index + 1} 行`);
console.log([
  '## 原因', `剧本第 ${index + 1} 次开发。`,
  '## 怎么解决的', '在 src/app.txt 加了一行。',
  '## 怎么验证的', ...(evidence.length ? evidence : ['跑了 node check.mjs，退出码 0。'])
].join('\n'));
