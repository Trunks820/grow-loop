import { PREFLIGHT_GATE_REASONS } from './gate.mjs';
import { defaultRedactor } from './redact.mjs';

/**
 * Dependency-aware package selection. Manifest order sets priority among packages that can run;
 * it never decides whether a package may run.
 */

// Manifest writes require an array. A single ID saved by an older workspace still waits.
export function packDependencies(packDef) {
  const value = packDef?.depends_on;
  return Array.isArray(value) ? value : value == null ? [] : [value];
}

/**
 * Dependency edges per package, independent of how the IDs are listed. A value that is not an
 * array stays as written, so changing its form counts as a change.
 */
export function dependencyGraph(manifest) {
  return Object.fromEntries(manifest.packs.map(({ id, depends_on: value }) =>
    [id, Array.isArray(value) ? [...new Set(value)].sort() : value ?? []]));
}

export function checkDependencies(state, packDef) {
  const missing = packDependencies(packDef).filter((depId) => state.packs[depId]?.status !== 'COMMITTED');
  return { satisfied: missing.length === 0, missing };
}

// Approving a preflight gate returns the package to PENDING, so it still waits for its dependencies.
// A later gate can wrap the preflight one, so follow the chain it resumes into.
function stillWaits(pack) {
  if (pack.status === 'PENDING') return true;
  if (pack.status !== 'PAUSED_FOR_HUMAN') return false;
  for (let gate = pack.gate; gate; gate = gate.prior_gate) {
    if (PREFLIGHT_GATE_REASONS.has(gate.reason) || gate.resume_status === 'PENDING') return true;
  }
  return false;
}

function canAdvance(state, packDefs, id) {
  const pack = state.packs[id];
  if (!pack || pack.status === 'COMMITTED') return false;
  // A started package keeps its place; a package that has not started waits for its dependencies.
  return pack.status !== 'PENDING' || checkDependencies(state, packDefs.get(id)).satisfied;
}

/**
 * Keep the active package while it can advance. Otherwise take the first package in manifest order
 * that has started or has all dependencies committed. When none can, return the first unfinished
 * package so `next` can explain the block.
 */
export function selectActivePack(state, manifest) {
  const packDefs = new Map((manifest?.packs || []).map((pack) => [pack.id, pack]));
  const order = state.pack_order || [];
  const current = state.active_pack_id;
  if (order.includes(current) && canAdvance(state, packDefs, current)) return current;
  return order.find((id) => canAdvance(state, packDefs, id))
    ?? order.find((id) => state.packs[id]?.status !== 'COMMITTED')
    ?? null;
}

function hasAdvanceablePack(state, manifest) {
  const packDefs = new Map((manifest?.packs || []).map((pack) => [pack.id, pack]));
  return (state.pack_order || []).some((id) => canAdvance(state, packDefs, id));
}

/**
 * Explain why `packId` cannot start. While another package can advance, only its own wait matters;
 * when none can, every waiting package is listed.
 */
export function explainBlock(state, manifest, packId) {
  const stuck = !hasAdvanceablePack(state, manifest);
  return { stuck, blocked: describeBlockedPacks(state, manifest).filter(({ id }) => stuck || id === packId) };
}

// Discard every chain ending in a ready package once. Only a cycle or a
// package waiting on a cycle can remain. Keep exact per-package diagnostics.
function unresolvedChains(edges) {
  const remaining = new Map();
  const dependents = new Map();
  const ready = [];
  for (const [id, deps] of edges) {
    if (!deps.length) ready.push(id);
    else remaining.set(id, deps.length);
    for (const dep of deps) {
      if (!dependents.has(dep)) dependents.set(dep, []);
      dependents.get(dep).push(id);
    }
  }
  for (const id of ready) {
    for (const child of dependents.get(id) ?? []) {
      const count = remaining.get(child) - 1;
      if (count) remaining.set(child, count);
      else {
        remaining.delete(child);
        ready.push(child);
      }
    }
  }
  return remaining;
}

function findCycle(startId, edges) {
  const path = [];
  const seen = new Set();
  const visit = (id) => {
    if (id === startId && path.length) return [...path, id];
    if (seen.has(id)) return null;
    seen.add(id);
    path.push(id);
    for (const dep of edges.get(id) ?? []) {
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    path.pop();
    return null;
  };
  return visit(startId);
}

/**
 * Explain why each unfinished package that has not started cannot start. `cycle` lists the loop
 * from the package back to itself.
 */
export function describeBlockedPacks(state, manifest) {
  const packDefs = new Map((manifest?.packs || []).map((pack) => [pack.id, pack]));
  const order = state.pack_order || [];
  const inOrder = new Set(order);
  // A package past preflight no longer waits, so only packages before it can form a cycle.
  const waits = (id) => inOrder.has(id) && Boolean(state.packs[id]) && stillWaits(state.packs[id]);
  const edges = new Map(order.filter(waits).map((id) => [id, packDependencies(packDefs.get(id)).filter(waits)]));
  const unresolved = unresolvedChains(edges);
  const blocked = [];
  for (const id of order) {
    if (state.packs[id]?.status !== 'PENDING') continue;
    const deps = packDependencies(packDefs.get(id)).filter((dep) => state.packs[dep]?.status !== 'COMMITTED');
    if (!deps.length) continue;
    blocked.push({
      id,
      waiting_on: deps.filter((dep) => inOrder.has(dep)),
      unknown: deps.filter((dep) => !Object.hasOwn(state.packs, dep)),
      removed: deps.filter((dep) => Object.hasOwn(state.packs, dep) && !inOrder.has(dep)),
      cycle: unresolved.has(id) ? findCycle(id, edges) : null
    });
  }
  return blocked;
}

/**
 * Reject dependencies that can never be met. `history` holds the workspace's package records,
 * including ones kept from earlier manifests; a committed package counts as met.
 */
export function validateDependencies(manifest, history = {}, redactor = defaultRedactor) {
  const label = (id) => redactor.redactString(id);
  const ids = new Set(manifest.packs.map(({ id }) => id));
  // Own records only, so an ID such as "constructor" is not read from the prototype.
  const record = (id) => (Object.hasOwn(history, id) ? history[id] : null);
  const committed = (id) => record(id)?.status === 'COMMITTED';
  for (const pack of manifest.packs) {
    if (pack.depends_on == null) continue;
    if (!Array.isArray(pack.depends_on) || pack.depends_on.some((dep) => typeof dep !== 'string' || !dep)) {
      throw new Error(`Pack ${label(pack.id)} must list pack IDs in depends_on.`);
    }
    for (const dep of pack.depends_on) {
      if (ids.has(dep) || committed(dep)) continue;
      throw new Error(Object.hasOwn(history, dep)
        ? `Pack ${label(pack.id)} depends on ${label(dep)}, which was removed from the manifest before it was committed.`
        : `Pack ${label(pack.id)} depends on unknown pack ${label(dep)}.`);
    }
  }
  // Packages past preflight no longer wait, so a loop through one cannot block the rest.
  const waits = (id) => ids.has(id) && (!record(id) || stillWaits(record(id)));
  const edges = new Map(manifest.packs.filter(({ id }) => waits(id)).map((pack) => [pack.id,
    (pack.depends_on || []).filter(waits)]));
  for (const id of unresolvedChains(edges).keys()) {
    const cycle = findCycle(id, edges);
    if (cycle) throw new Error(`Packs depend on each other in a cycle: ${cycle.map(label).join(' -> ')}.`);
  }
}
