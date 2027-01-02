// A coach reading a client's full workout log: every exercise and set, for
// the Training tab in the coach dashboard.
//
// The log is the client's own data (users/{uid}/workouts). Nothing is copied
// onto the coach's side: every request checks, server-side,
//   1. the coach ↔ client link is active on both sides
//      (coaches/{coachUid}/clients/{clientUid} and
//       users/{clientUid}/coachInvites/{coachUid}), and
//   2. the client said yes to sharing the full log
//      (users/{clientUid}.coachSharing.workoutLogs === true) and hasn't
//      switched Workouts off (coachShare.workoutLogsAllowed).
// So unlinking or switching sharing off cuts access on the next request.
//
// Only the fields the review needs leave the server (sanitizeSession). What
// the client wrote on an exercise (coachNote) and why they skipped one
// (skipReason) are added only while they share those too
// (coachShare.workoutNotesAllowed); any other free text is left out.
//
// Mounted at /api/coach/workout-log (coach plan required):
//   GET /:clientUid?days=84
//     → { log: { from, to, truncated, sessions: [...newest first] } }
'use strict';

const express = require('express');
const { readStoredWorkout } = require('../../workoutFormat');
const { workoutLogsAllowed, workoutNotesAllowed } = require('../coachShare');
const { isManaged } = require('../managedClients');

const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DAY_MS = 86400000;
const DEFAULT_DAYS = 84;
const MAX_DAYS = 180;
const MAX_WORKOUTS = 300;
const MAX_EXERCISES = 60;
const MAX_SETS = 60;
const RATING_KEYS = ['progressive', 'fatigue', 'missedWeightGoal', 'missedRepGoal'];

// Keys set by the app (src/js/workout-coach.js).
const SKIP_REASONS = ['pain', 'time', 'equipment', 'tired', 'other'];
const NOTE_MAX = 300;

const arr = v => (Array.isArray(v) ? v : []);
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

function text(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function num(v, min, max) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return Math.round(n * 100) / 100;
}

function dayOf(v) {
  const m = typeof v === 'string' ? v.match(/^\d{4}-\d{2}-\d{2}/) : null;
  return m && !Number.isNaN(Date.parse(m[0] + 'T00:00:00Z')) ? m[0] : null;
}

const isWarmup = type => type === 'warmup' || type === 'warm-up';

// A session loaded from a program or template: its sets are laid out ahead
// and only count once ticked (same rule as the app's usual-session.js).
function isPlanned(workout) {
  const meta = obj(workout.metadata);
  return meta.planned === true || meta.source === 'program';
}

// Where a lift was done, as a comparison key: '' the usual gym and machine,
// a string for a named other gym / saved machine, null when it can't be
// compared with anything (an unnamed gym or machine). Same rule as the app's
// progressiveOverload.js entryGymKey.
function placeOf(entry, workout) {
  const ctx = entry.sessionCtx || workout._sessionCtx;
  if (!ctx || typeof ctx !== 'object') return { key: '', label: '' };
  const gymName = text(ctx.gymName, 60);
  const gym = ctx.altGym ? (gymName.toLowerCase().replace(/\s+/g, ' ') || null) : '';
  const parts = [];
  if (ctx.altGym) parts.push(gymName || 'Another gym');
  if (!ctx.altMachine) return { key: gym, label: parts.join(' · ') };
  parts.push(text(ctx.machineName, 60) || 'Another machine');
  const machine = ctx.machineId ? String(ctx.machineId).slice(0, 80) : '';
  return { key: gym === null || !machine ? null : gym + '|m:' + machine, label: parts.join(' · ') };
}

// Reps in reserve the client logged for set i. Targets are not logged effort.
function loggedRir(entry, i) {
  const rir = num(arr(entry.rirArray)[i], 0, 20);
  if (rir !== null) return rir;
  const rpe = num(arr(entry.rpeArray)[i], 1, 10);
  if (rpe !== null) return Math.round((10 - rpe) * 100) / 100;
  return num(entry.feltRIR, 0, 20);
}

// → { sets, planned }: the working sets done, and how many were laid out.
function entrySets(entry, planned) {
  const done = arr(entry.completedArray);
  const skipped = arr(entry.skippedArray);
  const types = arr(entry.setTypeArray);
  const weights = arr(entry.weightsArray);
  const sets = [];
  let laidOut = 0;
  arr(entry.repsArray).slice(0, MAX_SETS).forEach((r, i) => {
    const type = text(types[i], 20).toLowerCase() || 'standard';
    if (isWarmup(type)) return;
    laidOut++;
    if (skipped[i] || (planned && !done[i])) return;
    const reps = num(r, 0, 1000);
    if (!reps) return;
    sets.push({ weight: num(weights[i], 0, 5000) || 0, reps, rir: loggedRir(entry, i), ...(type !== 'standard' ? { type } : {}) });
  });
  return { sets, laidOut };
}

// Older and imported workouts: flat sets, or exercises with their own sets.
function legacyEntries(workout) {
  const rows = arr(workout.sets).length
    ? workout.sets.map(s => ({ ...obj(s), name: obj(s).exercise || obj(s).name }))
    : arr(workout.exercises).flatMap(e => arr(obj(e).sets).map(s => ({ ...obj(s), name: e.name || e.exercise, unit: obj(s).unit || e.unit })));
  return rows.map(s => ({
    exercise: s.name, unit: s.unit || workout.unit,
    repsArray: [s.reps], weightsArray: [s.weight], rirArray: [s.rir], rpeArray: [s.rpe], setTypeArray: [s.type || s.setType],
  }));
}

/** One stored workout as the coach sees it, or null when nothing was lifted. */
function sanitizeSession(id, storedDate, storedTitle, workout, { notes = false } = {}) {
  if (!workout || typeof workout !== 'object') return null;
  // The workout's own date is the client's local day.
  const date = dayOf(workout.date) || dayOf(storedDate);
  if (!date) return null;
  const planned = isPlanned(workout);
  const meta = obj(workout.metadata);
  const log = arr(workout.log).length ? workout.log : legacyEntries(workout);

  // Quick log stores one row per set: join rows of the same lift, unit and place.
  const lifts = new Map();
  for (const raw of log) {
    const entry = obj(raw);
    const name = text(entry.exercise, 120);
    if (!name) continue;
    const { sets, laidOut } = entrySets(entry, planned);
    if (!laidOut) continue;
    const place = placeOf(entry, workout);
    const unit = /^lb/i.test(String(entry.unit || '')) ? 'lb' : 'kg';
    const key = [name.toLowerCase(), unit, place.key === null ? '\u0000' + place.label : place.key].join('\u0001');
    let lift = lifts.get(key);
    if (!lift) {
      if (lifts.size >= MAX_EXERCISES) continue;
      lift = { name, unit, placeKey: place.key, place: place.label, laidOut: 0, sets: [] };
      lifts.set(key, lift);
    }
    lift.laidOut += laidOut;
    const swappedFrom = text(entry.replacedFrom, 120);
    if (swappedFrom && swappedFrom.toLowerCase() !== name.toLowerCase()) lift.swappedFrom = swappedFrom;
    if (notes) {
      const note = text(entry.coachNote, NOTE_MAX);
      if (note && !lift.note) lift.note = note;
      if (SKIP_REASONS.includes(entry.skipReason)) lift.skipReason = entry.skipReason;
    }
    lift.sets.push(...sets.slice(0, MAX_SETS - lift.sets.length));
  }
  const exercises = [...lifts.values()];
  for (const e of exercises) if (e.sets.length) delete e.skipReason;
  if (!exercises.some(e => e.sets.length)) return null;

  const eff = obj(workout.efficiency);
  const ratingSrc = obj(workout.sessionRating);
  const rating = {};
  for (const k of RATING_KEYS) {
    const v = num(ratingSrc[k], 1, 5);
    if (v !== null) rating[k] = v;
  }
  return {
    id: String(workout.id || id).slice(0, 160),
    date,
    title: text(workout.title, 120) || text(storedTitle, 120),
    planned,
    programId: text(meta.programId, 160) || null,
    programName: text(meta.programName, 120),
    day: text(meta.programDay, 120) || text(meta.sessionName, 120) || text(meta.templateName, 120),
    durationMin: num(eff.durationMin, 1, 600),
    rating: Object.keys(rating).length ? rating : null,
    exercises,
  };
}

// → { ok: true } or { ok: false, status, code, message }
// `allowed` decides on the client's stored sharing switches; `denied` is the
// 403 when it says no. Also used by coachActivity.js.
async function checkClientAccess(db, coachUid, clientUid, allowed, denied) {
  const [rosterSnap, inviteSnap, userSnap] = await Promise.all([
    db.collection(`coaches/${coachUid}/clients`).doc(clientUid).get(),
    db.collection(`users/${clientUid}/coachInvites`).doc(coachUid).get(),
    db.collection('users').doc(clientUid).get(),
  ]);
  // No account yet (src/managedClients.js): only the coach's own entries exist.
  if (rosterSnap.exists && isManaged(rosterSnap.data())) return { ok: true, roster: rosterSnap.data() };
  const active = snap => snap.exists && snap.get('status') === 'active';
  if (!active(rosterSnap) || !active(inviteSnap)) {
    return { ok: false, status: 404, code: 'coach.not_linked', message: 'This client is not linked to your roster.' };
  }
  if (!allowed(userSnap.exists ? userSnap.get('coachSharing') : null)) return { ok: false, status: 403, ...denied };
  return { ok: true, roster: rosterSnap.data() || {}, sharing: userSnap.exists ? userSnap.get('coachSharing') : null };
}

const checkWorkoutLogAccess = (db, coachUid, clientUid) => checkClientAccess(db, coachUid, clientUid, workoutLogsAllowed,
  { code: 'coach.workout_log_not_shared', message: 'This client hasn’t shared their full workout log with you.' });

async function loadWorkoutLog({ db, clientUid, now, days, notes = false }) {
  const iso = ms => new Date(ms).toISOString().slice(0, 10);
  const from = iso(now.getTime() - (days - 1) * DAY_MS);
  // A client east of UTC can already be on tomorrow's date.
  const to = iso(now.getTime() + DAY_MS);
  const snap = await db.collection(`users/${clientUid}/workouts`)
    .where('date', '>=', from).orderBy('date', 'desc').limit(MAX_WORKOUTS).get();
  const seen = new Set();
  const sessions = [];
  for (const d of snap.docs) {
    const s = sanitizeSession(d.id, d.get('date'), d.get('title'), readStoredWorkout(d.get('workout'), d.get('workoutFormat')), { notes });
    if (!s || s.date < from || s.date > to || seen.has(s.id)) continue;
    seen.add(s.id);
    sessions.push(s);
  }
  sessions.sort((a, b) => b.date.localeCompare(a.date));
  return { from, to, truncated: snap.docs.length >= MAX_WORKOUTS, sessions };
}

function createCoachWorkoutsRouter({ db, sendError, sendSuccess, resolveCallerUid, now = () => new Date() }) {
  const router = express.Router();

  router.get('/:clientUid', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const clientUid = String(req.params.clientUid || '').trim();
    if (!UID_RE.test(clientUid)) return sendError(res, 422, 'coach.invalid_client', 'Invalid client id.');
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || DEFAULT_DAYS, 7), MAX_DAYS);
    try {
      const coachUid = await resolveCallerUid(req.user);
      if (!coachUid) return sendError(res, 409, 'coach.not_migrated', 'Your account needs to complete migration first. Contact support.');
      const access = await checkWorkoutLogAccess(db, coachUid, clientUid);
      if (!access.ok) return sendError(res, access.status, access.code, access.message);
      const notes = workoutNotesAllowed(access.sharing);
      const log = { ...await loadWorkoutLog({ db, clientUid, now: now(), days, notes }), notesShared: notes };
      return sendSuccess(res, 200, { log });
    } catch (err) {
      console.error('GET /api/coach/workout-log/:clientUid failed:', err);
      return sendError(res, 500, 'coach.server_error', 'Could not load this client’s workouts.');
    }
  });

  return router;
}

module.exports = { createCoachWorkoutsRouter, checkClientAccess, checkWorkoutLogAccess, loadWorkoutLog, sanitizeSession };
