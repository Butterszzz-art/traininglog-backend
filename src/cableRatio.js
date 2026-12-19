// Cable ratio: single (1:1) vs double (2:1) pulley machines.
//
// On a 2:1 cable the stack number is about twice the load the lifter moves,
// so volume (Σ weight × reps) counts half of it. The app stores the ratio on
// each saved machine (src/js/machines.js, synced as the "machines" store:
// users/{uid}/syncItems { store: 'machines', data: JSON machine }). Typed
// weights, PRs and overload advice stay in stack numbers; only volume uses
// the factor.
//
// Same rules as the app's machines.js entryFactor (keep the two in step):
//   - an entry tagged sessionCtx { altMachine, machineId } uses that saved
//     machine's ratio; an unsaved machine ({ altMachine } with no id) gets 1;
//   - an altGym entry gets 1 (main machine at another gym);
//   - an untagged entry uses the ratio of the exercise's main machine,
//     matched by normalised name (lowercased, trimmed, whitespace collapsed);
//   - a workout-level `_sessionCtx` applies when the entry has none.
'use strict';

const RATIOS = ['1:1', '2:1'];

function exerciseKey(name) {
  return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** '1:1', '2:1' or '' (not sure). */
function cleanRatio(v) {
  const r = String(v == null ? '' : v).replace(/\s+/g, '');
  return RATIOS.indexOf(r) >= 0 ? r : '';
}

/** Share of the stack number actually moved: 0.5 on a 2:1 cable. */
function ratioFactor(ratio) {
  return cleanRatio(ratio) === '2:1' ? 0.5 : 1;
}

/**
 * { main: {exerciseKey: f}, byId: {id: f} } from a list of saved machines,
 * holding only machines whose factor isn't 1.
 */
function factorIndex(all) {
  const idx = { main: {}, byId: {} };
  (Array.isArray(all) ? all : []).forEach(m => {
    if (!m || typeof m !== 'object') return;
    const f = ratioFactor(m.ratio);
    if (f === 1) return;
    if (m.id) idx.byId[m.id] = f;
    if (m.main && m.exercise) idx.main[exerciseKey(m.exercise)] = f;
  });
  return idx;
}

/** Load factor for one logged entry (1 when there's no index). */
function entryFactor(idx, entry, workout) {
  if (!idx || !entry) return 1;
  const ctx = entry.sessionCtx || (workout && workout._sessionCtx) || null;
  if (ctx && ctx.altMachine) {
    return (ctx.machineId && idx.byId[ctx.machineId]) || 1;
  }
  if (ctx && ctx.altGym) return 1;
  return idx.main[exerciseKey(entry.exercise || entry.name)] || 1;
}

/** True when the index has no 2:1 machine at all (volume is unchanged). */
function isEmptyIndex(idx) {
  return !idx || (!Object.keys(idx.main || {}).length && !Object.keys(idx.byId || {}).length);
}

/** Machines from syncItems docs (deleted and unreadable items skipped). */
function machinesFromSyncDocs(docs) {
  const out = [];
  (Array.isArray(docs) ? docs : []).forEach(d => {
    const v = d && typeof d.data === 'function' ? d.data() : d;
    if (!v || v.deleted || typeof v.data !== 'string') return;
    try { out.push(JSON.parse(v.data)); } catch { /* skip bad item */ }
  });
  return out;
}

/**
 * The user's factor index from their synced machines, or null when they
 * have no 2:1 machine (or the read fails: volume then counts in full, as
 * before, rather than failing the request).
 */
async function loadFactorIndex(db, uid) {
  if (!db || !uid) return null;
  try {
    const snap = await db.collection(`users/${uid}/syncItems`).where('store', '==', 'machines').get();
    const idx = factorIndex(machinesFromSyncDocs(snap.docs));
    return isEmptyIndex(idx) ? null : idx;
  } catch (err) {
    console.error('[cableRatio] machines read failed:', err.message);
    return null;
  }
}

module.exports = {
  exerciseKey, cleanRatio, ratioFactor, factorIndex, entryFactor, isEmptyIndex,
  machinesFromSyncDocs, loadFactorIndex,
};
