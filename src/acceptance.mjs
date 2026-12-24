import fs from 'node:fs';
import path from 'node:path';

export const ACCEPTANCE_RESULTS = ['pass', 'fail', 'no_evidence'];

const EVIDENCE_LABELS = { output: '命令输出', screenshot: '截图', log: '日志片段', file: '文件' };

export function evidenceLabel(types) {
  return types.length ? types.map((type) => EVIDENCE_LABELS[type] ?? type).join('、') : '没写，按「应该看到」交';
}

/**
 * Each acceptance criterion of a package: its ID, text, the evidence it asks for and who checks it.
 * grow-me writes criteria as "AC1 · text" with `acceptance_details`; a hand-written criterion without
 * an ID is numbered by position.
 */
export function packAcceptance(packDef) {
  const details = new Map((Array.isArray(packDef?.acceptance_details) ? packDef.acceptance_details : [])
    .filter((detail) => typeof detail?.id === 'string')
    .map((detail) => [detail.id, detail]));
  const criteria = (Array.isArray(packDef?.acceptance_criteria) ? packDef.acceptance_criteria : [])
    .filter((entry) => typeof entry === 'string' && entry.trim())
    .map((entry) => entry.match(/^(\S+?)\s+·\s+([\s\S]+)$/) ?? [null, null, entry]);
  // A criterion without an ID, or repeating an earlier one, gets the next number no other criterion uses.
  const used = new Set(criteria.map(([, id]) => id).filter(Boolean));
  const seen = new Set();
  for (const match of criteria) {
    if (match[1] && seen.has(match[1])) match[1] = null;
    else if (match[1]) seen.add(match[1]);
  }
  let next = 1;
  const freeId = () => {
    while (used.has(`AC${next}`)) next += 1;
    used.add(`AC${next}`);
    return `AC${next}`;
  };
  return criteria.map((match) => {
    const id = match[1] ?? freeId();
    const detail = details.get(id);
    return {
      id,
      text: match[2].trim(),
      ...(detail?.final === true && { final: true }),
      evidence: Array.isArray(detail?.evidence) ? detail.evidence.filter((type) => typeof type === 'string') : [],
      checker: detail?.checker === 'human' ? 'human' : 'ai'
    };
  });
}

// Criteria a reviewer gives a result for; the human checks the rest.
export function reviewedAcceptance(packDef) {
  return packAcceptance(packDef).filter(({ checker }) => checker !== 'human');
}

// The executor's per-criterion lines in 「怎么验证的」, such as "- AC1：跑了 npm test，输出最后一行 ok".
export function acceptanceEvidenceFromNote(verification, ids) {
  const found = new Map();
  const wanted = new Set(ids);
  for (const line of String(verification ?? '').split(/\r?\n/)) {
    const match = line.trim().match(/^(?:[-*+]\s*)?(\S+?)\s*[:：]\s*(.+)$/);
    if (match && wanted.delete(match[1])) found.set(match[1], match[2].trim());
  }
  return found;
}

// The project's own instructions for starting it and running its tests.
export function findVerifyGuide(repoDir) {
  if (!repoDir) return null;
  return ['VERIFY.md', 'AGENTS.md', 'README.md'].find((name) => fs.existsSync(path.join(repoDir, name))) ?? null;
}
