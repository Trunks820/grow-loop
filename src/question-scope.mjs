import { createHash } from 'node:crypto';
import { createGate } from './gate.mjs';

// The opaque key compares the original text even when the logged question was redacted.
function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Only questions from the same import can be shared. A free-form reply stays attached
// to the entire group, so group only questions with exactly the same audience.
export function questionGroups(manifest) {
  const byPack = new Map();
  const audiences = new Map();
  for (const pack of manifest.packs) {
    const texts = pack.open_questions;
    if (!Array.isArray(texts) || !texts.length || pack.ambiguity_resolved === true) continue;
    const ids = pack.open_question_ids;
    const batch = pack.handoff?.question_batch;
    const stable = typeof batch === 'string' && batch.trim() && pack.handoff.source != null
      && Array.isArray(ids) && ids.length === texts.length && new Set(ids).size === ids.length
      && [...texts, ...ids].every(item => typeof item === 'string' && item.trim());
    const source = [manifest.project, manifest.upstream_source, pack.handoff?.source, batch];
    const rows = texts.map((text, index) => {
      const id = stable ? ids[index] : null;
      const key = JSON.stringify([source, id, text, stable ? null : pack.id]);
      if (!audiences.has(key)) audiences.set(key, []);
      const packs = audiences.get(key);
      if (packs.at(-1) !== pack.id) packs.push(pack.id);
      return { id, text, packs };
    });
    byPack.set(pack.id, { rows, source });
  }
  for (const packs of audiences.values()) packs.sort();
  const groups = new Map();
  for (const [packId, { rows, source }] of byPack) {
    const grouped = new Map();
    for (const { id, text, packs } of rows) {
      const key = JSON.stringify(packs);
      if (!grouped.has(key)) grouped.set(key, { pack_ids: packs, ids: [], questions: [] });
      const group = grouped.get(key);
      if (id) group.ids.push(id);
      group.questions.push(text);
    }
    groups.set(packId, [...grouped.values()].map(({ pack_ids, ids, questions }) => {
      const entries = questions.map((text, i) => JSON.stringify([ids[i], text]));
      const key = fingerprint([source, pack_ids, entries.sort()]);
      return { questions, question_scope: { key, ids, pack_ids } };
    }));
  }
  return groups;
}

export function ambiguityGate(pack, group) {
  const { questions, question_scope } = group;
  const coverage = question_scope.ids.length ? `回答适用于工作包 ${question_scope.pack_ids.join('、')}。` : '';
  return {
    ...createGate('AMBIGUITY', `${pack.id} 开工前还有没回答的需求问题。${coverage}`, {
      questions, recommended_action: 'answer_and_resume', allowed_resume_actions: ['approve', 'abort']
    }),
    question_scope
  };
}

// Only state written by human resume is authoritative. Never use plan decisions
// or an inherited copy to grant a new approval.
export function pendingQuestions(state, pack, groups = []) {
  const local = pack.resolved_gates?.AMBIGUITY;
  const reused = [];
  const pending = groups.filter(({ question_scope: scope, questions }) => {
    if (scope.pack_ids.length === 1) {
      if (local?.question_scope) return local.question_scope.key !== scope.key;
      return scope.ids.length > 0 || !local || JSON.stringify(local.questions) !== JSON.stringify(questions);
    }
    for (const id of scope.pack_ids) {
      const answer = state.packs[id]?.decisions?.find(item => item.gate_reason === 'AMBIGUITY'
        && item.action === 'approve' && !item.superseded && item.question_scope?.key === scope.key && item.decision?.trim());
      if (!answer) continue;
      if (id !== pack.id) reused.push({ ...answer, from_pack: id });
      return false;
    }
    return true;
  });
  if (reused.length) pack.reused_answers = reused;
  else delete pack.reused_answers;
  return pending;
}

// Invalidate only answers affected by the acknowledged edit. Preserve the current
// stage and any independent gate, including an external-effect approval in progress.
export function reconcileQuestionScopes(state, previous, manifest) {
  const before = questionGroups(previous);
  const after = questionGroups(manifest);
  const keys = groups => (groups ?? []).map(group => group.question_scope.key).sort();
  for (const pack of Object.values(state.packs)) {
    const { id } = pack;
    const current = keys(after.get(id));
    if (JSON.stringify(keys(before.get(id))) === JSON.stringify(current)) continue;
    const valid = new Set(current);
    // Committed packages retain the historical decision, even after removal from
    // the manifest. Restoring an earlier wording must not reactivate it.
    if (pack.status === 'COMMITTED') {
      for (const answer of pack.decisions ?? []) {
        if (answer.gate_reason === 'AMBIGUITY' && !valid.has(answer.question_scope?.key)) answer.superseded = true;
      }
      continue;
    }
    const approval = pack.resolved_gates?.AMBIGUITY;
    if (approval && !valid.has(approval.question_scope?.key)) delete pack.resolved_gates.AMBIGUITY;
    if (pack.decisions) pack.decisions = pack.decisions.filter(answer =>
      answer.gate_reason !== 'AMBIGUITY' || valid.has(answer.question_scope?.key));
    delete pack.reused_answers;
    if (pack.gate?.reason === 'AMBIGUITY') {
      pack.status = pack.gate.resume_status ?? 'PENDING';
      pack.gate = null;
    }
    if (pack.status !== 'PENDING') pack.questions_changed = new Date().toISOString();
  }
}

export function refreshQuestions(state, pack, manifest) {
  if (pack.inflight_run || pack.gate || pack.status === 'COMMITTED') return;
  if (pack.status !== 'PENDING') {
    // An implementation already exists. Keep its run and the review budgets, but
    // neither a previous verdict nor a closure-only review covers the changed brief.
    if (pack.questions_changed && ['VERIFY', 'REVIEW', 'READY_TO_COMMIT'].includes(pack.status)) {
      pack.status = 'VERIFY';
      pack.review_changed_questions = true;
      pack.last_verify = null;
      pack.last_review = null;
      delete pack.passed_by;
      delete pack.reviewed_tree;
      delete pack.review_session;
      delete pack.prepared_run;
      delete pack.last_passed_baseline_failures;
    }
    const [pending] = pendingQuestions(state, pack, questionGroups(manifest).get(pack.id));
    if (pending) {
      pack.gate = { ...ambiguityGate(pack, pending), resume_status: pack.status };
      // Delayed refresh after an in-flight run must yield the same shell question ID on every read.
      if (pack.questions_changed) pack.gate.created_at = pack.questions_changed;
      pack.status = 'PAUSED_FOR_HUMAN';
    }
  }
  delete pack.questions_changed;
}
