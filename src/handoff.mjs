import fs from 'node:fs';
import path from 'node:path';
import { defaultRedactor } from './redact.mjs';
import { isScopeDirectory, repoRelativePath } from './scope-paths.mjs';
import { validateDecisions, validateManifest } from './state.mjs';

const REPORT_FIELDS = ['valid', 'errors', 'requirements', 'criteria', 'work_entries', 'revision', 'limits'];
const PACK_ARRAYS = ['depends_on', 'acceptance_criteria', 'open_questions', 'external_effects', 'scope_files', 'tags'];

export function readHandoff(filePath, existingIds = [], redactor = defaultRedactor) {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('--handoff must point to an existing JSON file.');
    if (error instanceof SyntaxError) throw new Error('--handoff must contain valid JSON. Convert an HTML plan with grow-me first.');
    throw error;
  }

  const isReport = input && REPORT_FIELDS.some((field) => Object.hasOwn(input, field));
  if (isReport) {
    const errors = input.errors ?? [];
    if (!Array.isArray(errors)) throw new Error('Handoff validation output must have an errors array.');
    if (input.valid !== true || errors.length) {
      const messages = errors.map((error) => typeof error === 'string'
        ? redactor.redactString(error)
        : JSON.stringify(redactor.redactValue(error)));
      throw new Error(`Handoff validation failed:\n- ${messages.join('\n- ') || 'Expected valid: true.'}`);
    }
  } else if (!input || !Object.hasOwn(input, 'project') || !Object.hasOwn(input, 'upstream_source')) {
    throw new Error('--handoff requires a grow-me task.manifest.json or validate-task.mjs --handoff output.');
  }
  validateManifest(input);
  validateDecisions(input, redactor);

  const knownIds = new Set([...existingIds, ...input.packs.map(({ id }) => id)]);

  const fileName = path.basename(filePath);
  const fallbackSource = input.revision == null ? fileName : `${fileName} (revision ${input.revision})`;
  const { project = path.parse(fileName).name, upstream_source = fallbackSource } = input;
  const source = upstream_source ?? fallbackSource;
  const sourceRef = typeof source === 'string' ? source : JSON.stringify(source);
  const packs = input.packs.map((entry) => {
    const { id, title, goal } = entry;
    const label = `Pack ${redactor.redactString(id)}`;
    const fields = Object.fromEntries(PACK_ARRAYS.map((field) => {
      const value = ['scope_files', 'tags'].includes(field) ? entry[field] ?? [] : entry[field];
      if (value != null && !Array.isArray(value)) throw new Error(`${label} must have an array for ${field}.`);
      return [field, value];
    }));
    for (const dep of fields.depends_on ?? []) {
      if (typeof dep !== 'string') throw new Error(`${label} must list pack IDs in depends_on.`);
      if (!knownIds.has(dep)) throw new Error(`${label} depends on unknown pack ${redactor.redactString(dep)}.`);
    }
    // Confirmed plan answers keep their exact wording for the task brief.
    const decisions = (entry.decisions ?? []).map(({ question, decision, at = null }) => ({ question, decision, at }));
    // grow-me 0.3.2 says what proves each criterion and who checks it.
    if (entry.acceptance_details != null && !Array.isArray(entry.acceptance_details)) {
      throw new Error(`${label} must have an array for acceptance_details.`);
    }
    const acceptanceDetails = (entry.acceptance_details ?? []).filter((detail) => typeof detail?.id === 'string')
      .map(({ id: criterion, evidence, checker }) => ({
        id: criterion,
        evidence: Array.isArray(evidence) ? evidence.filter((type) => typeof type === 'string') : [],
        checker: checker === 'human' ? 'human' : 'ai'
      }));
    const pack = {
      id, title, goal, ...fields, ...(acceptanceDetails.length && { acceptance_details: acceptanceDetails }),
      ...(decisions.length && { decisions }),
      upstream_ref: `${sourceRef}#${id}`, handoff: { source }
    };
    pack.handoff.needs = packNeeds(pack);
    return pack;
  });
  const manifest = { project, upstream_source, packs };
  validateManifest(manifest);
  return manifest;
}

function hasTextEntries(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.trim());
}

/**
 * Fields a package must have before it starts: what it delivers, which files it may change and
 * how it is accepted. Imported packages also need a risk and tags.
 */
export function packNeeds(pack, repoDir) {
  const needs = [];
  if (!pack) return needs;
  if (typeof pack.goal !== 'string' || !pack.goal.trim()) needs.push('goal');
  // A file that does not exist yet is fine. A directory or a path outside the repository matches no file.
  const usable = (file) => repoRelativePath(file.trim(), repoDir) !== null && !isScopeDirectory(file.trim(), repoDir);
  if (!hasTextEntries(pack.scope_files) || !pack.scope_files.some(usable)) needs.push('scope_files');
  if (!hasTextEntries(pack.acceptance_criteria)) needs.push('acceptance_criteria');
  if (!pack.handoff) return needs;
  if (!['low', 'medium', 'high'].includes(pack.risk)) needs.push('risk');
  if (!hasTextEntries(pack.tags)) needs.push('tags');
  return needs;
}

const FILL_HINTS = {
  goal: 'goal is one sentence saying what the package delivers',
  scope_files: 'scope_files lists the repository files or globs the package may change, not directories',
  acceptance_criteria: 'acceptance_criteria lists at least one check a person can observe',
  risk: 'risk is low, medium, or high',
  tags: 'tags lists at least one tag'
};

export function packFillSteps(needs) {
  return [
    `Fill the package in the workspace manifest.json: ${[...new Set(needs)].map((field) => FILL_HINTS[field]).join('; ')}.`,
    'Run: grow-loop manifest-ack --reason "<reason>"',
    ...(needs.includes('scope_files') ? ['To add scope files via the CLI, run: grow-loop pack scope --id <ID> --add <file> --reason "<reason>"'] : [])
  ];
}
