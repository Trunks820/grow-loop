import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, getStatePaths, readVerificationBaseline } from './state.mjs';
import { inRoundTechDebt } from './tech-debt.mjs';
import { priorAcceptanceGaps } from './review-report.mjs';
import { lessonDirs, relatedProjectCards, selectCards } from './lesson-cards.mjs';
import { buildRedactor } from './redact.mjs';
import { getBudgets, getRepairRounds, getTierReviews, isClosureReview, priorReviewItems, tierKey, tierReviewLimit } from './router.mjs';
import { getVerificationPlan } from './verify.mjs';
import { evidenceLabel, findVerifyGuide, packAcceptance } from './acceptance.mjs';
import { namesCode, scanReferences } from './ref-scan.mjs';
import { hasGlob, isScopeDirectory, repoRelativePath, scopeMatcher } from './scope-paths.mjs';

export { isScopeDirectory };

const briefFields = {
  pitfalls: '避坑提示',
  co_change_files: '要一起改的文件',
  preserve_behaviors: '要保住的旧行为'
};

const emptyReport = /^(?:无|没有|暂无)[。.!！]?$/;
export const completionSections = { reason: '原因', solution: '怎么解决的', verification: '怎么验证的' };
// Bump when the brief format changes, so a brief prepared by an older version is rebuilt.
export const TASK_BRIEF_FORMAT = 10;

export function taskFingerprint(ctx, pack, packDef, stage, instanceId) {
  const { paths } = ctx;
  const inputs = {
    status: pack.status,
    tier1_repairs: pack.tier1_repairs,
    tier2_repairs: pack.tier2_repairs,
    review_rounds: pack.review_rounds,
    tier1_reviews: pack.tier1_reviews,
    tier2_reviews: pack.tier2_reviews,
    review_limits: [pack.tier1_review_limit, pack.tier2_review_limit],
    repair_limits: [pack.tier1_repair_limit, pack.tier2_repair_limit],
    current_tier: pack.current_tier,
    active_instance: pack.active_instance,
    last_verify: pack.last_verify,
    findings: pack.pending_blocking_findings,
    decisions: pack.decisions,
    continue_pending: stage === 'implement' ? pack.continue_pending : undefined,
    gates: pack.resolved_gates,
    completion_note: stage === 'review' ? pack.completion_note : undefined,
    evidence_note: stage === 'review' ? pack.evidence_note : undefined,
    choice_answers: pack.choice_answers,
    brief_format: TASK_BRIEF_FORMAT,
    config: ctx.config
  };
  const hash = createHash('sha256').update(JSON.stringify(inputs));
  const role = stage === 'review' ? 'review' : 'dev';
  hash.update(JSON.stringify([
    selectCards(ctx, packDef, { role, instance: instanceId }).map(({ id, title, do: action, why, path: file }) => [id, title, action, why, file]),
    role === 'review' ? relatedProjectCards(ctx, packDef).map(({ id, title }) => [id, title]) : []
  ]));
  const files = [paths.manifestSnapshotPath, paths.techDebtJsonPath];
  if (stage === 'implement' && ctx.config?.verification?.baseline) files.push(paths.baselinePath);
  for (const file of files) {
    hash.update('\0');
    try {
      hash.update(fs.readFileSync(file));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return hash.digest('hex');
}

export function matchesPreview(pack, stage, instance, fingerprint) {
  const preview = pack.prepared_run;
  if (!preview?.brief_digest || preview.instance !== instance || preview.stage !== stage ||
      preview.fingerprint !== fingerprint || typeof preview.run_dir !== 'string' ||
      preview.task_file !== path.join(preview.run_dir, 'task.md')) return false;
  try {
    return createHash('sha256').update(fs.readFileSync(preview.task_file)).digest('hex') === preview.brief_digest;
  } catch {
    return false;
  }
}

function textItems(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()) : [];
}


function verificationTestFiles(packDef, repoDir) {
  const files = new Set();
  for (const { command } of getVerificationPlan(undefined, packDef)) {
    // Keep quoted arguments together, including quotes after an option's '='.
    const args = command.match(/(?:[^\s"';&|<>()]+|"[^"]*"|'[^']*')+/g) ?? [];
    for (const arg of args) {
      const file = arg.replace(/"([^"]*)"|'([^']*)'/g, '$1$2').replace(/^--[\w-]+=/, '').split('::', 1)[0];
      // Keep skipping shell patterns in command arguments, including brace expansion.
      if (!file || file.startsWith('-') || file.includes('://') || hasGlob(file) || /[\]{}]/.test(file)) continue;
      const relative = repoRelativePath(file, repoDir);
      if (!relative) continue;
      const isTest = /(?:^|\/)(?:test|tests|__tests__)\/.+/.test(relative) ||
        /^(?:test_.+)|(?:_test|\.test|\.spec)\..+$/.test(path.posix.basename(relative));
      if (isTest && !isScopeDirectory(relative, repoDir)) files.add(relative);
    }
  }
  return files;
}

export function taskBriefWarnings(packDef, config, repoDir) {
  const warnings = [];
  for (const [field, heading] of Object.entries(briefFields)) {
    if (!textItems(packDef[field]).length) warnings.push(`「${heading}」未填写。`);
  }
  for (const [index, hint] of (Array.isArray(packDef.pitfalls) ? packDef.pitfalls : []).entries()) {
    if (typeof hint === 'string' && hint.trim() && !namesCode(hint)) {
      warnings.push(`第 ${index + 1} 条避坑提示未点名代码：${hint}`);
    }
  }
  const scope = new Set([...textItems(packDef.scope_files), ...textItems(packDef.co_change_files)].map((file) => file.trim()));
  for (const file of scope) {
    if (isScopeDirectory(file, repoDir)) warnings.push(`范围里的「${file}」是目录，请列出具体文件。`);
  }
  const scopedPaths = scopeMatcher(repoDir, scope);
  for (const file of verificationTestFiles(packDef, repoDir)) {
    if (!scopedPaths.has(file)) {
      warnings.push(`验证命令点名的「${file}」不在本包范围，执行者改不了它；要改请用 pack scope 扩范围。`);
    }
  }
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  return warnings.map(redactor.redactString);
}

function reportSection(markdown, matchesHeading) {
  let fence = null;
  let inSection = false;
  let section = null;
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/);
  const listItem = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+(.+)$/;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const item = line.match(listItem)?.[1].trim();
    const atxHeading = /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line);
    const setextHeading = !item && /^ {0,3}\S/.test(line) && /^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[index + 1] || '');
    if (atxHeading || setextHeading) {
      const heading = line.trim().replace(/^#{1,6}[ \t]+|[ \t]+#+$/g, '');
      inSection = matchesHeading(heading);
      if (inSection) {
        section ??= { headings: [], entries: [] };
        section.headings.push(heading);
      }
      if (!atxHeading) index++;
      continue;
    }
    if (inSection) section.entries.push({ line, item });
  }
  return section;
}

function reportItemText(text) {
  return text.trim().replace(/^\[[ xX]\]\s*/, '').replace(/^(\*{1,2}|_{1,2})(.+?)\1(?=[。.!！]?$)/, '$2').trim();
}

export function parseOutOfScopeItems(markdown, { includeSection = false } = {}) {
  const section = reportSection(markdown, (heading) => heading.includes('超范围没改'));
  const items = [];
  for (const { item } of section?.entries ?? []) {
    const text = item && reportItemText(item);
    if (text && !emptyReport.test(text)) items.push(item);
  }
  return includeSection ? { items, hasSection: section !== null } : items;
}

export function parseImplementBlockedReason(markdown) {
  const section = reportSection(markdown, (heading) => heading.includes('没做完'));
  if (!section) return null;
  const lines = section.entries.map(({ line }) => line);
  const body = lines.map((line) => reportItemText(line.trim().replace(/^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/, ''))).filter(Boolean);
  if (body.some((text) => !emptyReport.test(text))) return lines.join('\n').trim();

  const notes = section.headings.map((heading) => heading.match(/没做完\s*[:：]\s*(.*)$/)?.[1].trim()).filter(Boolean);
  const reason = notes.filter((text) => !emptyReport.test(reportItemText(text))).join('\n');
  return reason || (body.length || notes.length ? null : '执行者没写原因');
}

/**
 * Read the three sections a finished implementation reply ends with. Each section keeps its text,
 * and `missing` lists the headings that are absent, empty or written as 无.
 */
export function parseCompletionNote(markdown) {
  const headings = new Set(Object.values(completionSections));
  const sections = new Map();
  let current = null;
  let fence = null;
  const lines = typeof markdown === 'string' ? markdown.replace(/^\uFEFF/, '').split(/\r?\n/) : [];
  const start = (text) => {
    const [, title, inline] = text.match(/^\*{0,2}([^*:：]+?)\*{0,2}\s*(?:[:：]\s*(.*))?$/) ?? [];
    current = headings.has(title) ? (sections.get(title) ?? sections.set(title, []).get(title)) : null;
    if (current && inline?.trim()) current.push(inline.trim());
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    // Fenced lines belong to the section, but a heading inside a fence does not start one.
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      current?.push(line);
      continue;
    }
    if (marker) {
      fence = marker[1];
      current?.push(line);
      continue;
    }
    const heading = line.match(/^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/);
    if (heading) {
      start(heading[1]);
      continue;
    }
    if (/^ {0,3}\S/.test(line) && !/^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]/.test(line) &&
        /^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[index + 1] ?? '')) {
      start(line.trim());
      index++;
      continue;
    }
    current?.push(line);
  }
  const note = {};
  const missing = [];
  for (const [key, heading] of Object.entries(completionSections)) {
    const body = (sections.get(heading) ?? []).join('\n').trim();
    const filled = body.split('\n').some((line) => {
      if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) return false;
      const text = reportItemText(line.trim().replace(/^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/, ''));
      return text && !emptyReport.test(text);
    });
    if (filled) note[key] = body;
    else missing.push(heading);
  }
  return { note, missing };
}

/**
 * Read the two fixed lines of a `## 没做完` reason: where the executor is stuck and what a person
 * has to do. A line written as 无 counts as missing.
 */
export function parseBlockedParts(reason) {
  const parts = {};
  for (const line of String(reason ?? '').split(/\r?\n/)) {
    const text = reportItemText(line.trim().replace(/^(?:[-+*]|\d{1,9}[.)])[ \t]+/, ''));
    const match = text.match(/^\*{0,2}(卡在哪|需要(?:人|你)做什么)\*{0,2}\s*[:：]\s*(.+)$/);
    const value = match?.[2].trim();
    if (!value || emptyReport.test(value)) continue;
    parts[match[1] === '卡在哪' ? 'stuck_at' : 'human_action'] ??= value;
  }
  return parts;
}

function addBriefField(lines, packDef, field, guidance) {
  lines.push(`## ${briefFields[field]}`);
  if (guidance) lines.push(guidance, '');
  const items = textItems(packDef[field]);
  lines.push(...(items.length ? items.map((item) => `- ${item}`) : ['未填写。']), '');
}

function addVerbatim(lines, decision) {
  if (typeof decision !== 'string' || !decision.trim()) {
    lines.push('未记录原话。', '');
    return;
  }
  const longest = (decision.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = '`'.repeat(longest + 1);
  lines.push(`${fence}text`, decision, fence, '');
}

function addDecisions(lines, packDef, pack, continuation) {
  lines.push('## 已经定了的', '与本任务书其他描述冲突时，以这里的原话为准。', '');
  const approvals = Object.entries(pack.resolved_gates || {})
    .filter(([reason, approval]) => reason !== 'EXTERNAL_EFFECT' || approval.questions?.length)
    .map(([gate_reason, approval]) => ({
      ...approval, gate_reason, action: 'approve', at: approval.approved_at
    }));
  const answered = new Set((pack.choice_answers ?? []).map(answer => answer.at).filter(Boolean));
  const gateDecisions = [...approvals, ...(pack.decisions || []), ...(pack.reused_answers || [])].filter(entry => {
    if (entry.gate_reason === 'CHOICE_NEEDED' && answered.has(entry.at)) return false;
    return !(continuation && entry.action === 'continue' && entry.at === continuation.at && entry.decision === continuation.decision);
  });
  const questions = new Set([...textItems(packDef.open_questions), ...gateDecisions.flatMap((entry) =>
    entry.gate_reason === 'EXTERNAL_EFFECT' ? [] : textItems(entry.questions))]);
  if (questions.size) {
    lines.push('本包提出的问题', ...[...questions].map((question) => `- ${question}`), '');
  }

  const decisions = Array.isArray(packDef.decisions) ? packDef.decisions.filter(Boolean) : [];
  for (const { question, decision, at } of decisions) {
    lines.push(`- 方案问题：${question || '未记录'}（时间：${at || '未记录'}）`, '');
    addVerbatim(lines, decision);
  }
  for (const { gate_reason, action, decision, at, question_scope, questions, from_pack } of gateDecisions) {
    lines.push(`- 门禁 \`${gate_reason}\`（${action}，时间：${at || '未记录'}）`, '');
    if (question_scope?.ids.length) {
      lines.push(`  ${from_pack ? `沿用工作包 ${from_pack} 的回答，` : ''}适用于工作包 ${question_scope.pack_ids.join('、')}。`,
        ...questions.map((text, i) => `  - ${question_scope.ids[i]}：${text}`), '');
    }
    if (gate_reason === 'EXTERNAL_EFFECT' && questions?.length) lines.push('仅限这些操作：' + questions.join('、'), '');
    addVerbatim(lines, decision);
  }
  if (!decisions.length && !gateDecisions.length) lines.push(answered.size || continuation ? '见上方的用户决定。' : '暂无决定记录。', '');
}

function addCompletionCheck(lines, pack) {
  lines.push('## 执行者的完成说明');
  const note = pack.completion_note;
  if (!note) {
    lines.push('没有记录。', '');
  } else {
    for (const [key, heading] of Object.entries(completionSections)) {
      lines.push(`### ${heading}`);
      if (key === 'verification' && note.criterion_evidence?.length) {
        for (const { id, text } of note.criterion_evidence) addVerbatim(lines, id + '：' + text);
        lines.push('以上是从长说明中提取的逐项证据，原说明仅保留摘要。', '');
      } else if (note[key]) addVerbatim(lines, note[key]);
      else lines.push('执行者没写。', '');
    }
  }
  lines.push('## loop 自己跑的验证');
  const verify = pack.last_verify;
  if (verify) {
    lines.push(`- 结果：${verify.passed ? '通过' : '没通过'}（${verify.source === 'cli' ? 'loop 实跑' : '自报'}）`);
    lines.push(`- 命令：${verify.command ? `\`${verify.command}\`` : '无记录'}`);
    lines.push(`- 摘要：${verify.summary || '无记录'}`);
    if (verify.source === 'cli' && verify.run_dir) {
      lines.push(`- 本轮验证记录（含各条命令的日志位置）：\`${path.join(verify.run_dir, 'verify-result.json').replace(/\\/g, '/')}\``);
    }
  } else {
    lines.push('没有记录。');
  }
  lines.push('', '分别核对执行者的逐项证据和 Loop 验证日志。另行实跑的接口、查库等有可核对的记录即可，不要求 Loop 重跑。结果冲突时查明差异并报告。', '');
}

function verifyGuideLine(repoDir) {
  const guide = findVerifyGuide(repoDir);
  return guide ? `仓库根目录的 \`${guide}\`，怎么启动、怎么跑测试照这里做。` : '仓库里没有 VERIFY.md、AGENTS.md 或 README.md，启动和测试照本任务书里的命令做。';
}

function addRiskChecks(lines, packDef) {
  if (packDef.acceptance_details?.some(c => c.final === true))
    lines.push('业务联验 ' + packDef.acceptance_details.filter(c => c.final === true).map(c => c.id).join('、') +
      '：串起实际入口、角色切换和最终结果。复用同版本、同环境、同条件下可追溯的证据，只补缺口。不要把中间状态当成完成，不重放写操作。', '');
  lines.push('涉及权限、状态或并发时，核对最可能假通过的反例和应保持不变的结果。涉及查询或批处理时，按实际数据规模、频率和索引核对扫描、往返和资源开销。只在授权范围内核实执行计划，缺证据要说明。', '');
}

function addReviewAcceptance(lines, packDef, repoDir) {
  addRiskChecks(lines, packDef);
  const acceptance = packAcceptance(packDef);
  if (!acceptance.length) return;
  lines.push('## 验收标准（逐条给结论）', '', `- 项目说明书：${verifyGuideLine(repoDir)}`, '');
  for (const { id, text, evidence, checker } of acceptance) {
    lines.push(`- ${id} · ${text}`);
    lines.push(checker === 'human' ? '  - 人验，不用给结论。' : `  - 要的证据：${evidenceLabel(evidence)}`);
  }
  lines.push('', '只做只读复核，不写库、不重放有副作用的请求。按本包要求核对实跑环境和结果，编译或静态审查不能代替运行证据。每条非人验项给出 `pass`（证据符合预期）、`fail`（结果不符）或 `no_evidence`（证据不足）。', '');
}

function addArtifactDirectory(lines, stateDir, packId) {
  const artifactsDir = path.join(getStatePaths(stateDir).artifactsDir, packId);
  lines.push('## 产物放哪');
  lines.push(`报告、截图和草稿一律放到 \`${artifactsDir.replace(/\\/g, '/')}/\`。请勿把这些产物写到仓库的其他位置或加入 Git。`, '');
}

function addReviewFindings(lines, heading, findings, instruction) {
  if (!findings?.length) return;
  lines.push(`## ${heading}`);
  if (instruction) lines.push(instruction, '');
  for (const { severity, title, summary, locator, detail } of findings) {
    lines.push(`- **[${severity}]** ${title || summary}${locator ? ` (\`${locator}\`)` : ''}${detail ? `: ${detail}` : ''}`);
  }
  lines.push('');
}

function firstSentence(text) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.match(/^.*?(?:[。！？]|[.!?](?=\s|$))/)?.[0] ?? line;
}

function addLessonCards(lines, cards) {
  if (!cards.length) return;
  lines.push('', '## 这个项目以前踩过的坑（照着做）');
  for (const card of cards) {
    const why = firstSentence(card.why);
    lines.push(`- **${card.id}** ${card.title}。要怎么做：${card.do.replace(/\s*\n\s*/g, ' ')}${why ? ` 为什么：${why}` : ''}（卡片：\`${card.path}\`）`);
  }
}

// The plan's core ideas go into every brief verbatim; a reviewer reports a change that goes against one.
function addCoreIdeas(lines, ctx, stage) {
  const ideas = ctx.manifest?.core_ideas;
  if (!ideas?.items?.length || ideas.confirmed === false) return;
  lines.push('## 核心想法（别做反）', '这是用户定的，这件事最要紧的几条。', '');
  lines.push(...ideas.items.map(({ text }, index) => `${index + 1}. ${text}`));
  if (stage === 'review') lines.push('', '改动跟哪条对着干，就当普通问题报，在 `detail` 里写明违背第几条；没有对着干就不用提。');
  lines.push('');
}

// The human's answers to the reviewer's trade-offs: the implementation follows them and the review checks them.
function addChoiceAnswers(lines, pack, stage) {
  const answers = pack.choice_answers ?? [];
  if (!answers.length) return;
  lines.push('## 你定的', stage === 'review'
    ? '用户对审查员提的取舍做了决定。核对改动跟下面一致，不一致就当挡住的问题报。'
    : '用户对审查员提的取舍做了决定，照着改。', '');
  for (const { title, label, decision } of answers) {
    lines.push(`- ${title}`, `  你选：${label}`);
    // An answer of another way already carries the human's words in its label.
    if (decision && label !== '另一种：' + decision) lines.push(`  你的原话：${decision}`);
  }
  lines.push('');
}

function addRuleGuidance(lines, ctx, packDef) {
  const related = relatedProjectCards(ctx, packDef);
  lines.push('', '`rule` 是「下次怎么做」，写了就会变成这个项目的错题卡片，以后对得上的包都会带着。只给挡住的问题写，而且只在以后别的包也可能再犯时写：写成「下次……」开头的一句话，说清下次该怎么做，`detail` 里写为什么。一次性的 bug 不写，留空。');
  if (related.length) {
    lines.push(`这个包的文件和标签已经有下面这些卡片（在 \`${lessonDirs(ctx).projectRel}/\`），意思一样的不要再写：`);
    lines.push(...related.map((card) => `- ${card.id} ${card.title}`));
  } else {
    lines.push('这个包的文件和标签还没有卡片。');
  }
}

/**
 * Build a bounded, self-contained UTF-8 task prompt for an executor or reviewer run.
 * Executors do NOT inherit the coordinator's chat history, so this injects only:
 * - Current work package scope & acceptance criteria
 * - Active verification / new-test policy
 * - Relevant high-signal lessons from earlier packages ("grow")
 * - Blocking findings to fix (in REPAIR mode) or Round-2 non-divergent closure scope (in REVIEW R2)
 */
export function buildTaskPrompt(ctx, { pack, packDef, stage, runDir, instance }) {
  const { stateDir, config, state } = ctx;
  const budgets = getBudgets(config);
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);
  const lines = [];

  const toolCheck = '- 只核对本角色本次需要的工具。复用相同环境已知的限制，未知时仅做获准的无副作用检查。工具可见或总控能用不代表本会话可用。受阻时说明影响，不提权、不重放。写库、部署等敏感操作必须先取得用户对本次操作的明确授权。';
  if (stage === 'review') {
    const tier = tierKey(pack.current_tier);
    const isRound2Closure = isClosureReview(pack, budgets);
    const blocking = [...budgets.blockingSeverities].map((severity) => `\`${severity}\``).join(' or ');
    lines.push(`# Closing Code Review (${tier} Round ${getTierReviews(pack, tier) + 1}/${tierReviewLimit(pack, tier, budgets)}) · ${pack.id}: ${pack.title}`);
    lines.push('');
    lines.push('## Hard Constraints');
    lines.push('- **READ-ONLY MODE**: Do NOT edit any source files, do NOT commit/push/deploy, do NOT run destructive commands.');
    lines.push(toolCheck);
    lines.push('- 你只负责独立只读审查，不接续开发会话。核对环境、版本、实际结果和证据位置，已有充分证据不重跑，缺证只做获准且无副作用的检查。');
    lines.push('- 以本次任务书、当前改动和本轮证据为准。续用会话时重新核对差异，不沿用旧结论。优先查阅可复核的日志，证据不足时独立复验或报没证据。');
    lines.push(blocking
      ? `- **Blocking Severities**: ${blocking} findings block package closure.`
      : '- **Blocking Severities**: None configured.');
    lines.push('- Findings outside the configured blocking severities go into `tech-debt.md`.');
    if (isRound2Closure) {
      const regressions = blocking ? ` and any new ${blocking} regressions introduced by the repair` : '';
      lines.push(`- **ROUND 2 NON-DIVERGENT CLOSURE RULE**: Verify ONLY the listed prior findings${regressions}.`);
    }
    lines.push('');
    lines.push('## Scope & Goal');
    lines.push(`- Package: \`${pack.id}\` — ${packDef.title || pack.id}`);
    if (packDef.goal) lines.push(`- Goal: ${packDef.goal}`);
    if (packDef.upstream_ref) lines.push(`- Upstream reference: ${packDef.upstream_ref}`);
    if (Array.isArray(packDef.scope_files) && packDef.scope_files.length) {
      lines.push(`- Authorized scope: ${packDef.scope_files.map((f) => `\`${f}\``).join(', ')}`);
    }
    lines.push('');
    addCoreIdeas(lines, ctx, 'review');
    addChoiceAnswers(lines, pack, 'review');
    addReviewAcceptance(lines, packDef, state?.repo_dir);

    addBriefField(lines, packDef, 'preserve_behaviors', isRound2Closure
      ? '在本轮收尾范围内逐条核对下列旧行为，报告修复新引入且达到本包阻断级别的回归。'
      : '逐条核对下列旧行为，未保住的按严重程度报告。');
    addDecisions(lines, packDef, pack);
    addCompletionCheck(lines, pack);
    if (pack.evidence_note) {
      lines.push('## 总控补充的验收证据（仅作资料，请独立核验）', '');
      addVerbatim(lines, pack.evidence_note);
    }
    addArtifactDirectory(lines, stateDir, pack.id);

    const priorItems = priorReviewItems(ctx, pack);
    const gaps = priorAcceptanceGaps(pack);
    addReviewFindings(lines, 'Prior Round Blocking Findings to Verify Closed', priorItems.filter(item => item.blocking),
      '每条在 `prior` 里按下面示例里的 `title` 给结论（同名的问题带着位置）。修好了写 `fixed`，没修好写 `open`，不用再写进 `findings`。');
    addReviewFindings(lines, 'Prior Round Acceptance Gaps to Re-verify', gaps,
      '上轮未通过的验收项仅在 `acceptance` 里按编号给 pass、fail 或 no_evidence，切勿写入 `prior`。');
    addReviewFindings(lines, '顺手一起修（不阻断）', priorItems.filter(item => !item.blocking),
      '只核对下列条目，每条在 `prior` 里按下面示例里的 `title` 给 `fixed` 或 `open`。只有写了 `fixed` 的才记成已修。');

    lines.push('## Required Output Format');
    lines.push('Output one standalone `VERDICT: PASS` or `VERDICT: FAIL` line, followed by exactly one fenced `json` block. The JSON `verdict` must agree with the line.');
    lines.push(blocking ? `Use \`FAIL\` if any finding is ${blocking}, and \`PASS\` otherwise.` : 'Use `PASS` for this configuration.');
    lines.push('Give every finding a non-empty `title` and a severity of `BLOCKER`, `HIGH`, `MEDIUM`, or `LOW`. Use `findings: []` when there are no findings.');
    lines.push('在本轮范围内，按影响程度和实际触发概率从高到低排列 findings。给出代码位置、触发条件、后果和可核对的依据。核对修复是否解决根因及原失败条件下的回归证据。按配置判定阻断，不凭猜测、个人偏好或数量要求凑问题。');
    lines.push('两条不同的问题要用不同的 `title`：下一次审查按标题逐条核对，同一个标题会被当成同一个问题。');
    lines.push('', 'VERDICT: PASS');
    lines.push('```json');
    const exampleSeverity = ['LOW', 'MEDIUM', 'HIGH', 'BLOCKER'].find((severity) => !budgets.blockingSeverities.has(severity));
    const exampleFindings = exampleSeverity
      ? [{ severity: exampleSeverity, title: '...', locator: 'File.ext#Class.method', detail: '...', rule: '' }]
      : [];
    const acceptance = packAcceptance(packDef).filter(({ checker }) => checker !== 'human')
      .map(({ id }) => ({ id, result: 'pass', evidence: '在哪核对到的', note: '' }));
    const prior = priorItems.map(({ key }) => ({ title: key, result: 'fixed' }));
    lines.push(`{ "verdict": "pass", "summary": "...", "findings": ${JSON.stringify(exampleFindings)}${acceptance.length ? `, "acceptance": ${JSON.stringify(acceptance)}` : ''}${prior.length ? `, "prior": ${JSON.stringify(prior)}` : ''} }`);
    lines.push('```');
    if (prior.length) {
      lines.push('', '`prior` 只填写示例中的 `title`，每条恰好一次，不包含验收项。');
    }
    if (acceptance.length) {
      lines.push('', '`acceptance` 要包含「验收标准」里每一条不是人验的验收，漏一条报告会被退回。`fail` 和 `no_evidence` 会自动算成挡住的问题，不用再写进 `findings`。');
    }
    addRuleGuidance(lines, ctx, packDef);
    lines.push('', '两种做法都说得通、要看用户想要哪种的地方，是取舍，不是毛病：不要写进 `findings`，写进 `choices`，loop 会停下来问用户。每条写 `title`（要定的是什么）、`detail`（为什么要用户定）、`options`（2–3 个，每个 `{ "id": "a", "label": "..." }`，id 用小写字母或数字）、`recommended`（你建议哪个，必填）和 `current`（现在的代码是哪个选项，看得出来就写）。');
  } else {
    const continuation = pack.continue_pending;
    const isRepair = getRepairRounds(pack) > 0;
    const repairs = pack.current_tier === 'tier2' ? pack.tier2_repairs : pack.tier1_repairs;
    const attempt = repairs > 0 ? ` attempt ${repairs}` : '';
    const modeLabel = continuation ? `CONTINUE (${pack.current_tier})`
      : isRepair ? `REPAIR (${pack.current_tier}${attempt})` : `INITIAL (${pack.current_tier})`;
    lines.push(`# Work Package ${pack.id} · ${modeLabel} — ${pack.title}`);
    lines.push('');
    if (continuation) {
      lines.push('## 接着写', '', '接着把目标做完，已完成的部分不要重做。', '', '### 上次停下的原因');
      addVerbatim(lines, continuation.blocked_reason);
      lines.push('### 人的决定原话');
      addVerbatim(lines, continuation.decision);
      lines.push('### 新加进范围的文件');
      const files = continuation.added_scope.map((file) => `- \`${file}\``);
      lines.push(...(files.length ? files : ['无。']), '');
    }
    lines.push('## Hard Constraints');
    lines.push('- Work strictly within the authorized repository and package scope below.');
    lines.push(toolCheck);
    lines.push('- 续用会话时先核对本次范围、决定和当前文件，再处理未解决的问题。旧会话中的授权和验证结果不能沿用。');
    lines.push('- 你负责实现和本会话能安全完成的逐项实测。先核对目标环境与生效版本，按授权使用实际可用的接口、页面或数据核对能力。测试环境不意味着部署。引用可复核的已有结果，勿重放写操作。');
    lines.push('- Loop 统一运行配置的验证命令。总控仅补你无法取得的证据，说明缺哪项、受何限制和已有记录位置。不要把整体验收交给总控。');
    lines.push('- Do NOT `git commit`, `git push`, merge branches, deploy, send external messages, or modify global user CLI configs.');
    lines.push('- Do NOT echo credentials, tokens, passwords, or internal addresses.');
    lines.push('- 做不到就按下面的格式写「没做完」停下。不许删测试、放宽或注释掉断言、跳过测试，也不许用假数据或桩代码冒充完成。');
    lines.push(`- 不要改 \`${lessonDirs(ctx).projectRel}/\` 里的错题卡片，那是 loop 自己维护的。`);

    const newTests = config?.verification?.new_tests || 'optional';
    if (newTests === 'forbidden') {
      lines.push('- **TEST POLICY (`forbidden`)**: Do NOT create new `*Test` / unit-test files. Preserve existing regression tests and rely on the configured live/smoke verification commands.');
    } else if (newTests === 'required') {
      lines.push('- **TEST POLICY (`required`)**: Add targeted automated tests covering the changed behavior and edge cases.');
    } else {
      lines.push('- **TEST POLICY (`optional`)**: Add tests only where they add concrete regression value without redundant boilerplate.');
    }
    lines.push('');

    addCoreIdeas(lines, ctx, 'implement');
    addChoiceAnswers(lines, pack, 'implement');
    lines.push('## Package Specification');
    if (packDef.goal) lines.push(`- **Goal**: ${packDef.goal}`);
    if (packDef.upstream_ref) lines.push(`- **Upstream Spec Anchor**: ${packDef.upstream_ref}`);
    if (Array.isArray(packDef.scope_files) && packDef.scope_files.length) {
      lines.push(`- **Allowed Scope**: ${packDef.scope_files.map((f) => `\`${f}\``).join(', ')}`);
    }
    const acceptance = packAcceptance(packDef);
    if (acceptance.length) {
      lines.push('- **Acceptance Criteria**（每条都要交证据，人验的除外）:');
      lines.push('  - 未指定部署目标时，先核实能否用本地服务连接获准的测试依赖。记录实际环境、操作和脱敏结果。验收步骤不授予迁移、写库或其他外部操作权限。');
      for (const { id, text, evidence, checker } of acceptance) {
        lines.push(`  - ${id} · ${text}（${checker === 'human' ? '人验，你不用交证据' : `要交的证据：${evidenceLabel(evidence)}`}）`);
      }
    }
    lines.push(`- **项目说明书**：${verifyGuideLine(state?.repo_dir)}`);
    addRiskChecks(lines, packDef);
    lines.push('');

    lines.push('涉及缺陷修复时，先根据复现结果、日志或代码路径定位根因，区分事实与推测。只修相关原因，不得靠吞异常、放宽断言或改变验收预期过关。修后按原失败条件复验，并核对相关正常路径和应保留的旧行为。无法复现或复验时，在「怎么验证的」中说明依据、限制和剩余风险。', '');
    for (const field of Object.keys(briefFields)) addBriefField(lines, packDef, field);
    addDecisions(lines, packDef, pack, continuation);

    lines.push('## 可能要一起改的文件', '', '### 可能要一起改，请确认', '授权范围以本包清单为准。');
    const references = scanReferences(state?.repo_dir || process.cwd(), stateDir, packDef);
    if (references.skipped) {
      lines.push(`没扫（${references.skipped}）。`);
    } else if (references.matches.size) {
      for (const [file, term] of references.matches) lines.push(`- \`${file}\`（命中 \`${term}\`）`);
    } else {
      lines.push('未找到范围外的引用文件。');
    }
    lines.push('');

    lines.push('## 转来的发现');
    if (packDef.forwarded_findings?.length) {
      for (const finding of packDef.forwarded_findings) {
        lines.push(`- 来源包 ${finding.from_pack_id}。原因：${finding.reason}`);
        lines.push(`  ${finding.content}`);
      }
    } else {
      lines.push('暂无。');
    }
    lines.push('');
    addArtifactDirectory(lines, stateDir, pack.id);

    if (isRepair) {
      addReviewFindings(lines, '要修的问题', pack.pending_blocking_findings);
      addReviewFindings(lines, '顺手一起修（不阻断）', inRoundTechDebt(stateDir, pack.id));
    }

    if (isRepair && pack.last_verify && !pack.last_verify.passed) {
      lines.push('## Last Machine Verification Failure');
      const failure = pack.last_verify.failure;
      lines.push(`- Command: \`${failure?.command || pack.last_verify.command || 'configured verify'}\``);
      lines.push(`- Summary: ${pack.last_verify.summary}`);
      if (failure) {
        lines.push(`- Exit code: ${failure.exit_code}`);
        lines.push(`- Timed out: ${failure.timed_out ? 'yes' : 'no'}`);
        lines.push(`- stdout log: \`${failure.stdout_log}\``);
        lines.push(`- stderr log: \`${failure.stderr_log}\``);
        if (failure.test_names.length) {
          lines.push('', '### Failed Tests', ...failure.test_names.map((name) => `- ${name}`));
        }
        if (failure.assertion_lines.length) {
          lines.push('', '### Assertion Lines', ...failure.assertion_lines.map((line) => `    ${line}`));
        }
        if (failure.excerpt) {
          lines.push('', '### Output Excerpt', ...failure.excerpt.split('\n').map((line) => `    ${line}`));
        }
      }
      lines.push('');
    }

    const verificationPlan = getVerificationPlan(config, packDef);
    if (verificationPlan.length) {
      lines.push('## Verification Commands');
      lines.push('交回后由 Loop 实跑以下命令。开发时只做定位和验收需要的检查，不重复整套构建。必须交付的证据仍逐条列出，未执行的明确写明。');
      for (const { command, source } of verificationPlan) {
        lines.push(`- \`${command}\` (${source})`);
      }
      lines.push('');
    }

    const baseline = config?.verification?.baseline;
    if (baseline) {
      const { baselinePath } = getStatePaths(stateDir);
      const recorded = readVerificationBaseline(baselinePath);
      lines.push('## 全量测试', '', `- 命令 \`${baseline.command}\``);
      const list = `\`${baselinePath.replace(/\\/g, '/')}\``;
      lines.push(recorded
        ? `- 本来就失败的有 ${recorded.failures.length} 条，名单在 ${list}。`
        : `- 名单文件 ${list} 尚未记录，请总控先运行 \`grow-loop verify --record-baseline\`。`);
      lines.push('- 只有名单外的新失败算本包的。全量命令由 Loop 交回后统一执行，开发时无需重复跑。', '');
    }

    lines.push('## 最终回复的报告方式');
    lines.push('发现需要改动但超出授权范围时，不要动这些位置。在最终回复末尾加入标题 `## 超范围没改`，每项单独一行，格式为 `- 位置：说明`。没有这类发现时省略该节。');
    lines.push('', '因范围限制、信息不足或环境问题等原因无法完成目标时，请在最终回复末尾加入标题 `## 没做完`，下面固定写两行：',
      '- 卡在哪：具体到文件、命令或缺的信息',
      '- 需要人做什么：写成人能直接照做的动作，比如把某个文件加进范围、提供某项配置、在两个做法里选一个',
      '完成目标时省略该节。');
    lines.push('', '完成目标时，在最终回复末尾固定写三节：`## 原因`（为什么要改，修问题就写根因）、`## 怎么解决的`（改了哪些地方、为什么这么改）、`## 怎么验证的`。写了「没做完」时省略这三节。');
    lines.push('', '`## 怎么验证的` 按验收逐条写，每条一行，格式为 `- AC1：做了什么，看到什么，证据在哪`。实现已完成，仅缺实测记录或约定由总控取证时，写 `- AC1：待补证 原因`，保留完成说明，不写「没做完」。实际失败要报告失败，人验项不用写。');
  }

  lines.push('', '## 性能与失败场景',
    '仅在本轮允许的实现、修复或审查范围内检查相关风险，优先处理高概率或高影响问题。',
    '- 数据量、请求量或并发增长后，检查循环查库、SQL 扫描范围、重复计算、批量处理、内存占用和网络调用成本。',
    '- 从异常输入、空值、边界、重复请求、并发竞争、外部依赖失败和部分成功等场景反推预期行为，核对现有保护和验证证据。',
    '区分实际验证与推断，说明关键验证缺口。不得凭假设新增验收条件或扩大本轮范围。', '');

  addLessonCards(lines, selectCards(ctx, packDef, { role: stage === 'review' ? 'review' : 'dev', instance }));

  ensureDir(runDir);
  const taskPath = path.join(runDir, 'task.md');
  const content = redactor.redactString(lines.join('\n') + '\n');
  fs.writeFileSync(taskPath, content, 'utf8');
  return taskPath;
}
