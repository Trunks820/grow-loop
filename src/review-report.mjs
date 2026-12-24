import { ACCEPTANCE_RESULTS } from './acceptance.mjs';

export const BLOCKING_REVIEW_SEVERITIES = ['BLOCKER', 'HIGH'];
const REVIEW_SEVERITIES = ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW'];
// What a later review says about each problem left from the review before it.
export const PRIOR_RESULTS = ['fixed', 'open'];

// Older workspaces kept missing evidence among the blocking findings.
export function priorAcceptanceGaps(pack) {
  const gaps = new Map();
  for (const item of pack?.pending_blocking_findings ?? []) {
    if (String(item.locator ?? '').startsWith('acceptance:')) gaps.set(item.locator, item);
  }
  for (const { id, result, note, evidence } of pack?.last_review?.acceptance ?? []) {
    if (result !== 'no_evidence') continue;
    const locator = 'acceptance:' + id;
    if (!gaps.has(locator)) gaps.set(locator, { locator, title: id + ' 没交证据', severity: 'no_evidence', detail: note || evidence });
  }
  return [...gaps.values()];
}

// Answers the loop keeps for itself at a choice stop.
const RESERVED_CHOICE_IDS = ['other', 'abort'];

export function getBlockingReviewSeverities(config) {
  const configured = config?.review?.blocking_severities ?? BLOCKING_REVIEW_SEVERITIES;
  return new Set(configured.map((severity) => String(severity).toUpperCase())
    .filter((severity) => REVIEW_SEVERITIES.includes(severity)));
}

// Some V8 SyntaxErrors omit the offset and include excerpts of the input.
// Scan the JSON grammar in that case so diagnostics can give a location without echoing the report.
function locateInvalidJson(json) {
  const whitespace = /[ \t\r\n]*/y;
  const string = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"/y;
  const primitive = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
  const pending = ['end', 'value'];
  let offset = 0;

  while (pending.length) {
    whitespace.lastIndex = offset;
    whitespace.exec(json);
    offset = whitespace.lastIndex;
    const expected = pending.pop();
    const char = json[offset];

    if (expected === 'value' && (char === '[' || char === '{')) {
      offset++;
      pending.push(char === '[' ? 'array start' : 'object start');
    } else if (expected === 'value' || expected === 'key') {
      const pattern = expected === 'key' || char === '"' ? string : primitive;
      pattern.lastIndex = offset;
      if (!pattern.exec(json)) return offset;
      offset = pattern.lastIndex;
    } else if (expected === ':' && char === ':') {
      offset++;
    } else if (expected === 'end') {
      return offset;
    } else if (expected === 'array start' || expected === 'array rest') {
      if (char === ']') offset++;
      else {
        if (expected === 'array rest' && json[offset++] !== ',') return offset - 1;
        pending.push('array rest', 'value');
      }
    } else if (expected === 'object start' || expected === 'object rest') {
      if (char === '}') offset++;
      else {
        if (expected === 'object rest' && json[offset++] !== ',') return offset - 1;
        pending.push('object rest', 'value', ':', 'key');
      }
    } else {
      return offset;
    }
  }
  return offset;
}

/**
 * Parse the Markdown format emitted by the closing review task. With `acceptanceIds`, the report must
 * give a result for each of those criteria; with `priorTitles`, one for each problem left from the last review.
 */
export function parseReviewReport(markdown, blockingSeverities = getBlockingReviewSeverities(),
  { acceptanceIds = null, priorTitles = null, priorGaps = [] } = {}) {
  const lines = markdown.split(/\r\n|\n|\r/);
  const verdictLines = [];
  const jsonBlocks = [];
  let fence = null;

  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*?)\s*$/);
    if (fence) {
      if (marker && !marker[2] && marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length) {
        fence.end = index;
        fence = null;
      }
    } else if (marker) {
      fence = { marker: marker[1], start: index };
      if (marker[2].trim().toLowerCase() === 'json') jsonBlocks.push(fence);
    } else if (/^\s*(?:\*\*)?VERDICT\s*:/.test(line)) {
      const match = line.match(/^\s*(\*\*)?VERDICT\s*:\s*(PASS|FAIL)\1\s*$/);
      verdictLines.push({ line: index + 1, verdict: match?.[2] });
    }
  }

  const errors = [];
  if (!verdictLines.length) errors.push('VERDICT line: expected a standalone VERDICT: PASS or VERDICT: FAIL.');
  for (const [index, entry] of verdictLines.entries()) {
    if (index > 0) errors.push(`Line ${entry.line}, VERDICT: duplicate conclusion.`);
    if (!entry.verdict) errors.push(`Line ${entry.line}, VERDICT: expected VERDICT: PASS or VERDICT: FAIL.`);
  }

  if (!jsonBlocks.length) return { errors: [...errors, 'JSON block: expected one fenced json code block.'] };
  for (const block of jsonBlocks.slice(1)) errors.push(`Line ${block.start + 1}, JSON block: only one block is allowed.`);
  const { start, end } = jsonBlocks[0];
  if (end === undefined) return { errors: [...errors, `Line ${start + 1}, JSON block: missing closing fence.`] };
  const conclusion = verdictLines[0];
  if (conclusion && conclusion.line > start + 1) {
    errors.push(`Line ${conclusion.line}, VERDICT: place the conclusion before the JSON block.`);
  }

  const json = lines.slice(start + 1, end).join('\n');
  let data;
  try {
    data = JSON.parse(json);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const position = error.message.match(/\bat position (\d+)(?: \(line \d+ column \d+\))?$/);
    const offset = position ? Number(position[1]) : locateInvalidJson(json);
    const preceding = json.slice(0, offset).split('\n');
    return { errors: [...errors, `Line ${start + 1 + preceding.length}, column ${preceding.at(-1).length + 1}, JSON block: invalid JSON syntax.`] };
  }

  const location = `JSON block at line ${start + 1}`;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { errors: [...errors, `${location}: expected a JSON object.`] };
  }
  const verdict = typeof data.verdict === 'string' ? data.verdict.toUpperCase() : null;
  if (verdict !== 'PASS' && verdict !== 'FAIL') {
    errors.push(`${location}, verdict: expected "pass" or "fail".`);
  } else if (conclusion?.verdict && conclusion.verdict !== verdict) {
    errors.push(`${location}, verdict: disagrees with VERDICT on line ${conclusion.line}.`);
  }
  if (data.summary !== undefined && typeof data.summary !== 'string') errors.push(`${location}, summary: expected a string.`);
  if (!Array.isArray(data.findings)) return { errors: [...errors, `${location}, findings: expected an array.`] };

  const findings = data.findings.map((finding, index) => {
    const fieldLocation = `${location}, finding ${index + 1}`;
    const severity = typeof finding?.severity === 'string' ? finding.severity.toUpperCase() : null;
    const title = typeof finding?.title === 'string' ? finding.title.trim() : '';
    if (!REVIEW_SEVERITIES.includes(severity)) errors.push(`${fieldLocation}, severity: expected BLOCKER, HIGH, MEDIUM, or LOW.`);
    if (!title) errors.push(`${fieldLocation}, title: expected a non-empty string.`);
    const normalized = { severity, title };
    for (const field of ['locator', 'detail', 'rule']) {
      if (finding?.[field] === undefined) continue;
      if (typeof finding[field] === 'string') normalized[field] = finding[field];
      else errors.push(`${fieldLocation}, ${field}: expected a string.`);
    }
    return normalized;
  });

  let acceptance = null;
  if (data.acceptance !== undefined) {
    if (!Array.isArray(data.acceptance)) errors.push(`${location}, acceptance: expected an array.`);
    else {
      acceptance = data.acceptance.map((item, index) => {
        const fieldLocation = `${location}, acceptance ${index + 1}`;
        const id = typeof item?.id === 'string' ? item.id.trim() : '';
        const result = typeof item?.result === 'string' ? item.result.toLowerCase() : null;
        if (!id) errors.push(`${fieldLocation}, id: expected a criterion ID such as AC1.`);
        if (!ACCEPTANCE_RESULTS.includes(result)) errors.push(`${fieldLocation}, result: expected pass, fail, or no_evidence.`);
        const normalized = { id, result };
        for (const field of ['evidence', 'note']) {
          if (item?.[field] === undefined) continue;
          if (typeof item[field] === 'string') normalized[field] = item[field];
          else errors.push(`${fieldLocation}, ${field}: expected a string.`);
        }
        return normalized;
      });
    }
  }
  if (acceptanceIds) {
    const given = (acceptance ?? []).map(({ id }) => id);
    for (const { id, result, evidence } of acceptance ?? []) {
      if (result === 'pass' && acceptanceIds.includes(id) && !evidence?.trim()) {
        errors.push(`acceptance: ${id} 给了 pass，但没写在哪核对到的证据（evidence）。`);
      }
    }
    for (const id of acceptanceIds.filter((criterion) => !given.includes(criterion))) {
      errors.push(`acceptance: 漏了 ${id} 的结论（每条不是人验的验收都要给 pass、fail 或 no_evidence）。`);
    }
    for (const id of new Set(given.filter((criterion, index) => criterion && (given.indexOf(criterion) !== index || !acceptanceIds.includes(criterion))))) {
      errors.push(`acceptance: ${id} ${acceptanceIds.includes(id) ? '给了不止一次结论' : '不是这个包要审查员核对的验收'}。`);
    }
  }

  // Trade-offs for the human: two ways that both make sense, where only the human knows which is wanted.
  let choices = null;
  if (data.choices !== undefined) {
    if (!Array.isArray(data.choices)) errors.push(`${location}, choices: expected an array.`);
    else {
      choices = data.choices.map((item, index) => {
        const fieldLocation = `${location}, choice ${index + 1}`;
        const title = typeof item?.title === 'string' ? item.title.trim() : '';
        const detail = typeof item?.detail === 'string' ? item.detail.trim() : '';
        if (!title) errors.push(`${fieldLocation}, title: 要写这条取舍是什么。`);
        if (!detail) errors.push(`${fieldLocation}, detail: 要写为什么这件事要人定。`);
        // Option IDs are answered as given, so they are lower case and never one of the loop's own answers.
        const optionId = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
        const options = Array.isArray(item?.options) ? item.options.map((choice) => ({
          id: optionId(choice?.id),
          label: typeof choice?.label === 'string' ? choice.label.trim() : ''
        })) : [];
        const ids = options.map(({ id }) => id);
        if (options.length < 2 || options.length > 3) errors.push(`${fieldLocation}, options: 要 2–3 个选项，现在是 ${options.length} 个。`);
        if (options.some(({ id, label }) => !id || !label)) errors.push(`${fieldLocation}, options: 每个选项都要有 id 和 label。`);
        if (new Set(ids).size !== ids.length || ids.some((id) => RESERVED_CHOICE_IDS.includes(id)) || ids.some((id) => id && !/^[a-z0-9][a-z0-9_-]*$/.test(id))) {
          errors.push(`${fieldLocation}, options: 选项 id 只用小写字母、数字、- 和 _（开头是字母或数字），不能重复，也不能叫 ${RESERVED_CHOICE_IDS.join('、')}。`);
        }
        const normalized = { title, detail, options };
        if (item?.recommended === undefined || item.recommended === null) errors.push(`${fieldLocation}, recommended: 要写你建议哪个选项。`);
        for (const field of ['current', 'recommended']) {
          if (item?.[field] === undefined || item[field] === null) continue;
          if (!ids.includes(optionId(item[field]))) errors.push(`${fieldLocation}, ${field}: 「${item[field]}」不在选项里。`);
          else normalized[field] = optionId(item[field]);
        }
        return normalized;
      });
    }
  }

  let prior = null;
  if (data.prior !== undefined) {
    if (!Array.isArray(data.prior)) errors.push(`${location}, prior: expected an array.`);
    else {
      prior = data.prior.map((item, index) => {
        const fieldLocation = `${location}, prior ${index + 1}`;
        const title = typeof item?.title === 'string' ? item.title.trim() : '';
        const result = typeof item?.result === 'string' ? item.result.toLowerCase() : null;
        if (!title) errors.push(`${fieldLocation}, title: expected the title of a problem from the last review.`);
        if (!PRIOR_RESULTS.includes(result)) errors.push(`${fieldLocation}, result: expected fixed or open.`);
        const normalized = { title, result };
        if (item?.note !== undefined) {
          if (typeof item.note === 'string') normalized.note = item.note;
          else errors.push(`${fieldLocation}, note: expected a string.`);
        }
        return normalized;
      });
    }
  }
  // Older briefs listed acceptance gaps alongside code findings. Ignore only an
  // exact redundant verdict. Never invent evidence, discard notes or settle a code issue.
  const redundant = [];
  if (priorTitles && prior?.length && priorGaps.length && !errors.length) {
    const gaps = new Map(priorGaps.map(({ title, locator }) => [title, locator.slice('acceptance:'.length)]));
    const results = new Map((acceptance ?? []).map(({ id, result }) => [id, result]));
    const seen = new Set();
    prior = prior.filter(item => {
      const { title, result } = item;
      const id = gaps.get(title);
      if (!results.has(id) || priorTitles.includes(title) || seen.has(id) ||
          result !== (results.get(id) === 'pass' ? 'fixed' : 'open')) return true;
      seen.add(id);
      redundant.push({ id, ...item });
      return false;
    });
  }
  if (priorTitles) {
    const given = (prior ?? []).map(({ title }) => title);
    for (const title of priorTitles.filter((expected) => !given.includes(expected))) {
      errors.push(`prior: 漏了「${title}」的结论（上一轮留下的每个问题都要给 fixed 或 open）。`);
    }
    for (const title of new Set(given.filter((item, index) => item && (given.indexOf(item) !== index || !priorTitles.includes(item))))) {
      errors.push(`prior: 「${title}」${priorTitles.includes(title) ? '给了不止一次结论' : '不是上一轮留下的问题'}。`);
    }
  }

  const blocking = new Set(blockingSeverities);
  const blockingIndex = findings.findIndex(({ severity }) => blocking.has(severity));
  const acceptanceBlocks = (acceptance ?? []).some(({ result }) => result && result !== 'pass')
    || (prior ?? []).some(({ result }) => result === 'open');
  if (verdict === 'FAIL' && blockingIndex === -1 && !acceptanceBlocks) {
    const blockingLabels = [...blocking].join(', ') || 'none';
    errors.push(`${location}, findings: FAIL requires at least one configured blocking finding or a criterion that did not pass (blocking severities: ${blockingLabels}).`);
  }
  if (verdict === 'PASS' && blockingIndex !== -1) {
    errors.push(`${location}, finding ${blockingIndex + 1}, severity: PASS cannot include ${findings[blockingIndex].severity} when it is configured to block.`);
  }
  return errors.length ? { errors } : {
    verdict, summary: data.summary ?? '', findings, ...(acceptance && { acceptance }), ...(prior && { prior }),
    ...(choices?.length && { choices }), ...(redundant.length && { redundant })
  };
}
