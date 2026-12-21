// Generated from packages/agent-core/reviewer.mjs in Trunks820/grow. Run npm run sync.
import { createHash } from 'node:crypto';
import { DEFAULT_MODEL } from './adapters/base.mjs';

// The same instance checks apply to a proposed local route and a configured package review.
// A model here is a declaration. It is never proof of the model that served a request.
export function reviewerConfigProblem(reviewer, cfg, implementers, configPath = 'config.json') {
  if (reviewer === 'self' || (cfg && String(cfg.kind ?? 'self').toLowerCase() === 'self')) return `审查员不能是总控自己（「${reviewer}」）。`;
  if (implementers?.has(reviewer)) return `审查员「${reviewer}」写过这个包的代码，不能审自己写的。`;
  if (!cfg) return `审查员「${reviewer}」不在配置的 executors 里。`;
  if (typeof cfg.model !== 'string' || !cfg.model.trim()) {
    return `审查员「${reviewer}」没在配置里登记模型：在 ${configPath} 的 executors.${reviewer} 里写上 "model"。`;
  }
  return null;
}

// The caller keeps the choice for one request. The digest detects changes, it cannot grant permission.
export function localReviewDecision(host, tools, options, identity) {
  const { request, reviewer, instance = reviewer, reviewerModel = null, reuse } = options;
  // "default" leaves the model to the CLI, so it names no model to compare.
  const namedModel = reviewerModel === DEFAULT_MODEL ? null : reviewerModel;
  const candidates = tools.filter((entry) => !entry.excluded && !entry.detection_only).map((entry) => entry.tool);
  const report = { host, tools, candidates, selection: null, cross_model_verified: false };
  const ask = (reason, message) => ({ ...report, action: 'ask_user', reason, message });
  if (!host.tool) return ask('host_unknown', '请先确认当前使用的 AI 工具，用 --host 指定后再查。无法确认时请暂停。');
  if (!reviewer) {
    return candidates.length
      ? ask('choose_reviewer', '请从候选中选择本次需求的审查者，也可以先暂停。')
      : ask('no_candidates', '没有其他可选工具。请决定是否先处理安装或登录问题，或改由人工审查。');
  }

  const chosen = tools.find((entry) => entry.tool === reviewer);
  if (!chosen || chosen.excluded) {
    return ask(chosen?.excluded ?? 'unknown_reviewer', '指定的审查者不符合条件，请重新运行 probe --local 后改选，或暂停。');
  }
  if (chosen.detection_only) {
    return ask('detection_only', '仅发现程序，尚未验证调用方式和只读权限。请改选已支持的工具。');
  }
  const sameModel = host.model && namedModel && host.model.toLowerCase() === namedModel.toLowerCase();
  if (sameModel && options.purpose !== 'gap') {
    return ask('same_model', '双方声明了相同模型。独立实例可以另作复核，跨模型审查需要另选。');
  }

  const modelComparison = sameModel ? 'same_label' : host.model && namedModel ? 'different_labels' : 'unknown';
  const fingerprint = createHash('sha256').update(JSON.stringify([
    request, host, identity, chosen, instance, reviewerModel, ...(options.reviewerEffort ? [options.reviewerEffort] : [])
  ])).digest('hex');
  if (reuse !== undefined && reuse !== fingerprint) {
    return ask('selection_changed', '需求、宿主、审查实例或工具状态已变，请重新选择。');
  }

  const cfg = { kind: chosen.adapter, model: reviewerModel, ...(['auto', 'acp'].includes(chosen.adapter) && { agent: chosen.tool }) };
  if (options.reviewerEffort) cfg.reasoning_effort = options.reviewerEffort;
  const pending = [];
  if (!chosen.check_on_use && chosen.adapter !== 'acp' && chosen.auth_status !== 'verified_by_cli') pending.push('authorization');
  if (!chosen.adapter_read_only) pending.push('read_only_adapter');
  if (reviewerConfigProblem(instance, cfg)) pending.push('reviewer_model');
  const choice = {
    tool: reviewer, instance_id: instance, requested_model: reviewerModel, model_comparison: modelComparison,
    fingerprint, pending, executor: reuse && !pending.length ? cfg : null
  };
  if (reuse && pending.length) {
    return {
      ...ask('reviewer_pending', '所选工具还有待确认项，请确认授权、只读接入方式和审查模型，或改选。'),
      selection: choice
    };
  }
  return {
    ...report,
    action: reuse ? 'rechecked' : 'selected',
    selection: choice
  };
}
