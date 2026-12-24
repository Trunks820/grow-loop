import fs from 'node:fs';
import path from 'node:path';
import { getStatePaths, readEvents, readJsonSafe } from './state.mjs';
import { summarizeLessons } from './lesson-cards.mjs';
import { buildRedactor } from './redact.mjs';
import { completionSections } from './task-builder.mjs';
import { getTierReviews, passedByLabel, TIER_LABELS, tierKey } from './router.mjs';
import { acceptanceEvidenceFromNote, packAcceptance } from './acceptance.mjs';
import { packTimings } from './report.mjs';
import { tokenSummary, usageRows } from './token-usage.mjs';

function esc(val) {
  return String(val ?? '无记录').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function collectRunStats(runsDir, packId) {
  const packRunsDir = path.join(runsDir, packId);
  if (!fs.existsSync(packRunsDir)) return [];
  const entries = fs.readdirSync(packRunsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  const out = [];
  for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = path.join(packRunsDir, ent.name);
    const res = readJsonSafe(path.join(dir, 'result.json'));
    const verification = ent.name.includes('-verify') ? readJsonSafe(path.join(dir, 'verify-result.json')) : null;
    const dry = readJsonSafe(path.join(dir, 'dry-run.json'));
    out.push({
      run_id: ent.name,
      has_dry_run: Boolean(dry),
      verification,
      result: res
    });
  }
  return out;
}

/**
 * Generate a sanitized two-layer delivery & retrospective evidence pack:
 * - Part 1: Human-Readable Executive Layer (one-page table + per-pack summary)
 * - Part 2: Six-Category Evidence Layer (lessons, verify/review, HITL gates,
 *           dispatch/escalation, machine verification, cost/tokens)
 */
export function generateEvidencePack(ctx, outputPath) {
  const { stateDir, config, manifest, state } = ctx;
  const paths = getStatePaths(stateDir);
  const events = readEvents(paths.eventsPath);
  const definitions = new Map(manifest.packs.map(def => [def.id, def]));
  const finalImplementations = new Map();
  const verifications = new Map();
  const reviews = new Map();
  const staleNotes = new Set();
  // Read the ledger in order. A changed criterion invalidates the earlier
  // verdict even if a later edit restores the original wording or ID.
  for (const event of events) {
    const id = event.pack_id;
    if (event.type === 'manifest_changed') {
      for (const affected of event.acceptance_invalidated ?? []) {
        staleNotes.add(affected);
        verifications.delete(affected);
        reviews.delete(affected);
      }
    } else if (event.type === 'implement_completed') {
      finalImplementations.set(id, event);
      staleNotes.delete(id);
      verifications.delete(id);
      reviews.delete(id);
    } else if (event.type === 'evidence_recorded') {
      // A previous verdict cannot stand in for review of a later supplement.
      reviews.delete(id);
    } else if (event.type === 'verify_recorded') verifications.set(id, event);
    else if (event.type === 'review_recorded') reviews.set(id, event);
  }
  const versionsByRun = new Map(events.filter(({ type, executor_version }) => ['dispatch_started', 'dispatch_finished'].includes(type) && executor_version !== undefined)
    .map(({ pack_id, run_id, executor_version }) => [`${pack_id}/${run_id}`, executor_version]));
  const lessonBook = summarizeLessons(ctx, events);
  const redactor = buildRedactor(config?.redaction?.extra_patterns || []);

  const lines = [];
  lines.push(`# ${manifest.project || 'Project'} 交付与复盘证据包 (\`grow-loop\`)`);
  lines.push('');
  lines.push(`> **生成时间**：${new Date().toISOString()}  `);
  lines.push(`> **循环状态**：\`${state.loop_status}\` · **Profile**：\`${state.profile}\`  `);
  lines.push('> **脱敏与事实口径**：本文档经 `grow-loop` 脱敏过滤器扫描，剔除密钥、令牌、密码与内网 IP；缺省数据一律标注「无记录」，不推测补填。');
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 第一部分：人读层（一页总表）');
  lines.push('');
  lines.push('| 包号 | 目标 | 最终执行者 | Commit | 文件数 / 增删行 | 返工轮次 (T1/T2) | 审查次数 (T1/T2) | 怎么过的 | 状态 |');
  lines.push('|---|---|---|---|---|---|---|---|---|');

  for (const id of state.pack_order) {
    const p = state.packs[id];
    const implementation = finalImplementations.get(id);
    const instance = implementation?.instance || p.active_instance || '未派发';
    const tool = implementation?.executor_tool || '无记录';
    const model = implementation?.executor_model || '无记录';
    const version = versionsByRun.get(`${id}/${implementation?.run_id}`);
    const versionLabel = version === undefined ? '' : ` · 版本 ${esc(version)}`;
    const sha = p.commit?.sha ? `\`${p.commit.sha.slice(0, 9)}\`` : '未提交';
    const diffStat = p.commit ? `${p.commit.files} files (\`+${p.commit.insertions}/-${p.commit.deletions}\`)` : '无记录';
    const repairs = `${p.tier1_repairs} / ${p.tier2_repairs}${p.escalated ? ' (已升级T2)' : ''}`;
    const completion = p.completed_externally ? ` · 在 loop 外完成（${esc(p.completed_externally.note)}）` : '';
    const reviews = `${getTierReviews(p, 'tier1')} / ${getTierReviews(p, 'tier2')}`;
    const passedBy = p.status === 'COMMITTED' ? esc(passedByLabel(p.passed_by)) : '还没提交';
    lines.push(
      `| **${esc(p.id)}** | ${esc(p.title)} | ${esc(instance)} · ${esc(tool)} / ${esc(model)}${versionLabel} | ${sha} | ${diffStat} | ${repairs} | ${reviews} | ${passedBy} | **${esc(p.status)}**${completion} |`
    );
  }
  lines.push('');

  lines.push('---');
  lines.push('');
  lines.push('## 第二部分：证据层（七类全量溯源）');
  lines.push('');

  // 1. Lesson cards: the project's own, plus shared cards this loop used.
  lines.push('### 1. 错题本');
  lines.push('');
  const usedIn = new Map();
  for (const [packId, ids] of lessonBook.used) {
    for (const id of ids) usedIn.set(id, [...(usedIn.get(id) ?? []), packId]);
  }
  const cards = [...lessonBook.project, ...lessonBook.shared.filter(({ id }) => usedIn.has(id))];
  if (!cards.length) {
    lines.push(`_\`${esc(lessonBook.projectRel)}/\` 里还没有卡片，这次也没用到共用卡片。_`);
  } else {
    lines.push('| 编号 | 什么情况 | 出处 | 这次用在了哪几包 | 状态 |');
    lines.push('|---|---|---|---|---|');
    for (const card of cards) {
      const status = card.status === 'active' ? '在用' : `停用（${card.disabled_reason || '没写原因'}）`;
      lines.push(`| ${esc(card.id)} | ${esc(card.title)} | ${esc(card.source || '无记录')} | ${esc((usedIn.get(card.id) ?? []).join('、') || '没用到')} | ${esc(status)} |`);
    }
  }
  lines.push('');

  // 2. Closing review & tech debt
  lines.push('### 2. 关包审查与非阻塞技术债分流');
  lines.push('');
  const reviewEvents = events.filter((e) => e.type === 'review_recorded');
  if (!reviewEvents.length) {
    lines.push('_无独立审查事件记录（可能配置为 `review.mode = none` 或尚未到达审查阶段）。_');
  } else {
    lines.push('| 时间 | 包号 | 轮次 | 审查实例 | 结论 | 阻断项 (BLOCKER/HIGH) | 非阻断转债务 (M/L) | 摘要 |');
    lines.push('|---|---|---|---|---|---|---|---|');
    for (const e of reviewEvents) {
      lines.push(
        `| ${esc(e.ts)} | ${esc(e.pack_id)} | ${e.tier ? `${TIER_LABELS[tierKey(e.tier)]} ${e.tier_round}/${e.max_rounds}` : `${e.round}/${e.max_rounds}`} | \`${esc(e.reviewer)}\`${e.review_mode === 'same_tool' ? '（同工具只读复核）' : ''} | **${esc(e.verdict)}** | ${e.blocking_count} | ${e.non_blocking_count} | ${esc(e.summary)} |`
      );
    }
  }
  lines.push('');

  const withdrawals = events.filter((e) => e.type === 'finding_withdrawn');
  lines.push('#### 撤回的审查意见');
  lines.push('');
  if (!withdrawals.length) {
    lines.push('无');
  } else {
    lines.push('| 时间 | 包号 | 第几次审查 | 撤回的意见 | 理由 | 证据 |');
    lines.push('|---|---|---|---|---|---|');
    for (const e of withdrawals) {
      const evidence = e.evidence?.kind === 'missing_locator' ? e.evidence.detail : `改动里的原文：${e.evidence?.detail ?? ''}`;
      lines.push(`| ${esc(e.ts)} | ${esc(e.pack_id)} | ${e.review_round} | [${esc(e.finding?.severity)}] ${esc(e.finding?.title)} | ${esc(e.reason)} | ${esc(evidence)} |`);
    }
  }
  lines.push('');

  // 3. Human-in-the-loop gate records
  lines.push('### 3. 人工授权与停等打断记录');
  lines.push('');
  const gateEvents = events.filter((e) => e.type === 'gate_paused' || e.type === 'gate_resumed');
  const pauseCount = events.filter((e) => e.type === 'gate_paused').length;
  lines.push(`- **累计停等闸门触发次数**：**${pauseCount} 次**（来源：\`events.jsonl\` 精确计数）。`);
  lines.push('');
  if (gateEvents.length) {
    lines.push('| 时间 | 事件 | 包号 | 闸门原因 | 动作 / 决策摘要 |');
    lines.push('|---|---|---|---|---|');
    for (const e of gateEvents) {
      lines.push(
        `| ${esc(e.ts)} | ${esc(e.type)} | ${esc(e.pack_id)} | \`${esc(e.gate_reason)}\` | ${esc(e.decision || e.summary || e.action || '')} |`
      );
    }
  }
  lines.push('');

  // 4. Dispatch, probe, escalation & infra immunity
  lines.push('### 4. 派发、升级与基建故障免疫记录');
  lines.push('');
  const routingEvents = events.filter((e) =>
    ['preflight_evaluated', 'escalated_to_tier2', 'infra_failure', 'infra_fallback', 'stale_result_dropped'].includes(e.type)
  );
  if (!routingEvents.length) {
    lines.push('_无派发或升级事件记录。_');
  } else {
    lines.push('| 时间 | 事件类型 | 包号 | 详情 |');
    lines.push('|---|---|---|---|');
    for (const e of routingEvents) {
      const detail =
        e.type === 'preflight_evaluated'
          ? `initial_tier=${e.initial_tier}, instance=${e.active_instance}, files=${e.blast_radius?.estimated_files ?? 0}`
          : e.type === 'escalated_to_tier2'
            ? `${e.from_instance} → ${e.to_instance} (${e.reason})`
            : e.type === 'stale_result_dropped'
              ? `丢弃旧派单 ${e.run_id} 的结果（${e.stage}；当前派单 ${e.current_run_id ?? '无'}，包状态 ${e.pack_status ?? '无'}）`
              : `${e.error_class || e.trigger}: ${e.summary || `${e.from_instance} -> ${e.to_instance}`} (修复额度未扣减)`;
      lines.push(`| ${esc(e.ts)} | \`${esc(e.type)}\` | ${esc(e.pack_id)} | ${esc(detail)} |`);
    }
  }
  lines.push('');

  lines.push('#### 执行程序换版本');
  lines.push('');
  const versionChanges = events.filter(({ type }) => type === 'executor_version_changed');
  if (!versionChanges.length) {
    lines.push('无');
  } else {
    lines.push('| 时间 | 包号 | 实例 | 旧路径 | 新路径 | 旧版本 | 新版本 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const e of versionChanges) {
      lines.push(`| ${esc(e.ts)} | ${esc(e.pack_id)} | ${esc(e.instance)} | ${esc(e.old_path)} | ${esc(e.new_path)} | ${esc(e.old_version)} | ${esc(e.new_version)} |`);
    }
  }
  lines.push('');

  // 5. Machine verification results
  lines.push('### 5. 机器验证结果');
  lines.push('');
  lines.push(`- **单测新增策略**：\`${esc(config?.verification?.new_tests || 'optional')}\``);
  lines.push('');
  const verifyEvents = events.filter((e) => e.type === 'verify_recorded');
  if (!verifyEvents.length) {
    lines.push('_无机器验证事件记录。_');
  } else {
    lines.push('| 时间 | 包号 | 结果 | 来源 | 命令 | 摘要 |');
    lines.push('|---|---|---|---|---|---|');
    for (const e of verifyEvents) {
      const source = e.source === 'cli' ? 'CLI 实跑' : '自报';
      lines.push(`| ${esc(e.ts)} | ${esc(e.pack_id)} | ${e.passed ? 'PASS' : 'FAIL'} | ${source} | \`${esc(e.command || '无记录')}\` | ${esc(e.summary)} |`);
    }
  }
  lines.push('');

  // 6. Per-pack runs, duration & token usage
  lines.push('### 6. 每包轮次、耗时与 Token 消耗');
  lines.push('');
  const packs = new Map(state.pack_order.map(id => [id, collectRunStats(paths.runsDir, id)]));
  const tokens = usageRows(events, packs);
  lines.push(...tokenSummary(tokens), '',
    '按工具分别统计。累计回执按同包、同角色、同实例的实际会话计算差额。— 表示无记录。主助手用量和金额无记录。', '',
    '| 包号 | 运行目录 (含 Dry-Run) | 实现与审查耗时 (秒) |',
    '|---|---|---|');
  const timing = packTimings(events);
  const breakdown = [];
  const seconds = value => Number.isFinite(value) ? value.toFixed(2) : '—';
  for (const id of state.pack_order) {
    const runs = packs.get(id);
    const row = timing.get(redactor.redactString(id)) ?? {};
    const stageTime = {};
    let totalSec = 0;
    let hasSec = false;
    let dryCount = 0;
    for (const r of runs) {
      if (r.verification) {
        for (const cmd of r.verification.commands ?? []) {
          if (!Number.isFinite(cmd.elapsed_seconds)) continue;
          stageTime.verify = (stageTime.verify ?? 0) + cmd.elapsed_seconds;
          if (r.run_id.includes('-verify-retry-')) stageTime.retry = (stageTime.retry ?? 0) + cmd.elapsed_seconds;
        }
      }
      if (r.has_dry_run) dryCount += 1;
      if (r.result && typeof r.result.elapsed_seconds === 'number') {
        totalSec += r.result.elapsed_seconds;
        const stage = r.result.stage;
        stageTime[stage] = (stageTime[stage] ?? 0) + r.result.elapsed_seconds;
        hasSec = true;
      }
    }
    const times = ['implement', 'review', 'verify', 'retry', 'prepare', 'waiting'].map(key => seconds(stageTime[key] ?? row[key]));
    breakdown.push(`| ${esc(id)} | ${times.join(' | ')} | ${row.fresh + row.resume ? row.fresh + ' / ' + row.resume : '—'} |`);
    lines.push(
      `| **${esc(id)}** | ${runs.length} (dry-run: ${dryCount}) | ${hasSec ? totalSec.toFixed(2) : '无记录'} |`
    );
  }
  lines.push('');

  if (tokens.length) {
    lines.push('#### 每次派单的 Token 增量', '',
      '| 包号 | 派单 | 工具 | 输入 | 非缓存输入（Codex） | 缓存读取 | 输出 | 备注 |',
      '|---|---|---|---:|---:|---:|---:|---|');
    for (const r of tokens) {
      const values = [r.input, r.fresh, r.cache, r.output].map(n => r.reason ? '—' : n ?? '—');
      const note = r.reason ?? (r.partial.length ? '部分计数缺失' : '');
      lines.push(`| ${esc(r.pack)} | ${esc(r.id)} | ${esc(r.tool)} | ${values.join(' | ')} | ${note} |`);
    }
    lines.push('');
  }

  lines.push('#### 分阶段耗时（秒）', '',
    '| 包号 | 实现 | 审查 | 验证 | 其中重跑 | 派单准备 | 已结束的等人时间 | 外部新开 / 请求续用 |',
    '|---|---|---|---|---|---|---|---|', ...breakdown, '',
    '只统计有记录的阶段，— 表示无记录。验证包含重跑。续用按派单参数计，未核实工具是否实际复用上下文。各项不代表端到端总耗时。', '');

  // 7. Completion notes next to the loop's own verification
  lines.push('### 7. 每包完成说明');
  lines.push('');
  const implemented = state.pack_order.filter((id) => finalImplementations.has(id));
  if (!implemented.length) lines.push('_无实现记录。_', '');
  for (const id of implemented) {
    const note = finalImplementations.get(id).completion_note;
    lines.push(`#### ${esc(id)} · ${esc(state.packs[id].title)}`, '');
    if (!note) {
      lines.push('- 完成说明：无记录');
    } else {
      for (const [key, heading] of Object.entries(completionSections)) {
        lines.push(`- ${heading}：${note[key] ? esc(note[key]) : '执行者没写'}`);
      }
    }
    // Only a verification after the last implementation checks the work these notes describe.
    if (staleNotes.has(id)) lines.push('- 上述说明对应变更前的验收标准。');
    const verify = verifications.get(id);
    lines.push(`- loop 验证：${verify
      ? `${verify.passed ? 'PASS' : 'FAIL'} · ${verify.source === 'cli' ? 'CLI 实跑' : '自报'} · \`${esc(verify.command || '无记录')}\``
      : '这一轮还没验证'}`, '');
  }

  // 8. Each criterion with the executor's evidence, the reviewer's result, and a column for the human.
  lines.push('### 8. 验收对照表');
  lines.push('');
  lines.push('逐项列出执行者的验证记录、总控补证及审查员结论。「你确认」一栏留给你填。');
  lines.push('');
  const resultLabels = { pass: '通过', fail: '没过', no_evidence: '没证据' };
  let acceptancePacks = 0;
  for (const id of state.pack_order) {
    const acceptance = state.packs[id].committed_acceptance ?? packAcceptance(definitions.get(id));
    if (!acceptance.length) continue;
    acceptancePacks += 1;
    const note = staleNotes.has(id) ? null : finalImplementations.get(id)?.completion_note;
    const executorEvidence = note?.criterion_evidence
      ? new Map(note.criterion_evidence.map(item => [item.id, item.text]))
      : acceptanceEvidenceFromNote(note?.verification, acceptance.map(({ id: criterion }) => criterion));
    const supplement = acceptanceEvidenceFromNote(state.packs[id].evidence_note, acceptance.map(c => c.id));
    const review = reviews.get(id);
    const results = new Map((review?.acceptance ?? []).map((item) => [item.id, item]));
    lines.push(`#### ${esc(id)} · ${esc(state.packs[id].title)}`, '');
    lines.push('| 验收 | 谁来验 | 验收证据 | 审查员结论 | 你确认 |');
    lines.push('|---|---|---|---|---|');
    for (const { id: criterion, text, checker } of acceptance) {
      const result = results.get(criterion);
      const reviewer = checker === 'human' ? '人验'
        : result ? `${resultLabels[result.result] ?? result.result}${result.evidence || result.note ? `：${result.evidence || result.note}` : ''}` : '这一版还没审';
      const extra = supplement.get(criterion);
      const given = [executorEvidence.get(criterion), extra && '总控补证：' + extra].filter(Boolean).join(' / ')
        || (checker === 'human' ? '人验' : staleNotes.has(id) ? '标准已变，待补证据' : '没写');
      lines.push(`| ${esc(`${criterion} · ${text}`)} | ${checker === 'human' ? '你' : '执行者交、审查员核对'} | ${esc(given)} | ${esc(reviewer)} |  |`);
    }
    lines.push('');
  }
  if (!acceptancePacks) lines.push('_清单里没有验收标准。_', '');

  // 9. Trade-offs the reviewers left to the human, with the answer and the human's words.
  lines.push('### 9. 要你定的取舍', '');
  const answered = state.pack_order.flatMap((id) => [
    ...(state.packs[id].choice_answers ?? []).map((answer) => ({ id, ...answer })),
    // Asked and still waiting for the human.
    ...(state.packs[id].pending_choices ?? []).filter(({ answer }) => !answer)
      .map(({ title, review_round: round }) => ({ id, review_round: round, title, label: '还没答', decision: '' }))
  ]);
  if (!answered.length) {
    lines.push('_审查员没有提要你定的取舍。_', '');
  } else {
    lines.push('| 包号 | 第几次审查提的 | 要定的是什么 | 你选的 | 你的原话 |');
    lines.push('|---|---|---|---|---|');
    for (const { id, review_round: round, title, label, decision } of answered) {
      lines.push(`| ${esc(id)} | 第 ${esc(round)} 次 | ${esc(title)} | ${esc(label)} | ${esc(decision || '没写')} |`);
    }
    lines.push('');
  }

  const finalText = redactor.redactString(lines.join('\n'));
  const target = outputPath || paths.evidenceMdPath;
  fs.writeFileSync(target, finalText, 'utf8');
  return { path: target, bytes: Buffer.byteLength(finalText, 'utf8'), scanHits: redactor.scanString(finalText) };
}
