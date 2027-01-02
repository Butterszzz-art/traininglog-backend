// Coach ↔ client data helpers. Pure functions only (no Firestore, no Express)
// so they can be unit-tested with plain node: scripts/test-coach-share.js.
//
// What a client shares with a linked coach is controlled by the client's own
// switches (users/{uid}.coachSharing). The phone builds a snapshot, the server
// strips whatever the client switched off, and the result is copied onto each
// active coach's roster doc (coaches/{coachUid}/clients/{clientUid}).

// nutrition (the food-level diary), photos (progress photos on check-ins,
// src/checkInPhotos.js), workoutLogs (every exercise and set), workoutNotes
// (what the client writes on an exercise and why they skipped one) and activity
// (each cardio session and daily steps) are opt-in:
// a coach only sees them after the client switches them on. The app asks once
// while one is undecided (decidedSharing). The others keep their original
// default (on); `workouts` is session counts, compliance and set totals, so
// clients who agreed to that are asked again before a coach sees the sets.
const SHARING_KEYS = ['checkIns', 'bodyweight', 'workouts', 'workoutLogs', 'workoutNotes', 'activity', 'nutrition', 'photos'];
const DEFAULT_SHARING = Object.freeze({ checkIns: true, bodyweight: true, workouts: true, workoutLogs: false, workoutNotes: false, activity: false, nutrition: false, photos: false });

// Fields on the coach's roster doc that come from the client's share, grouped
// by the sharing switch that controls them. Turning a switch off deletes these.
const SHARE_FIELDS = {
  checkIns: ['checkIns', 'lastCheckInAt', 'latestCheckInJson'],
  bodyweight: ['bodyweight', 'currentBodyweight', 'weeklyWeightChangePercent'],
  workouts: ['weeklyWorkouts', 'workoutsLoggedThisWeek', 'workoutsWeekStart', 'compliancePercent', 'activeProgramName', 'activeProgramId', 'activeProgramStartDate', 'sessionTimes', 'weeklyMuscleSets'],
  // Nothing is copied onto the roster for these two: the coach reads the
  // client's own workouts (src/routes/coachWorkouts.js) and synced food log at request time (src/routes/coachNutrition.js), so
  // switching it off cuts access straight away.
  workoutLogs: [],
  workoutNotes: [], // same
  // Cardio is read from the client's synced log (src/routes/coachActivity.js).
  // Steps only exist on the phone, so the share carries them.
  activity: ['dailySteps', 'stepsGoal'],
  nutrition: [],
  // The photos live under the client (src/checkInPhotos.js) and are deleted
  // by the sharing route; this is the roster's list of dates that have them.
  photos: ['photoDates'],
};

// Photos reach a coach only with both switches on: they belong to check-ins,
// and they need their own yes.
function photosAllowed(sharing) {
  const s = normalizeSharing(sharing);
  return s.checkIns === true && s.photos === true;
}

// The full log needs its own yes, and Workouts on: switching Workouts off
// means the coach sees nothing about training.
function workoutLogsAllowed(sharing) {
  const s = normalizeSharing(sharing);
  return s.workouts === true && s.workoutLogs === true;
}

// Notes and skip reasons sit on the workouts, so they need those shared too.
function workoutNotesAllowed(sharing) {
  return workoutLogsAllowed(sharing) && normalizeSharing(sharing).workoutNotes === true;
}

const MAX_CHECKINS = 12;
const MISSED_CHECKIN_GRACE_DAYS = 3;
const NEW_CHECKIN_MAX_AGE_DAYS = 7;
const MAX_BODYWEIGHT = 120;
const MAX_WEEKS = 12;
const MAX_SESSION_TIMES = 12;
const MAX_STEP_DAYS = 120;
const MUSCLE_KEYS = ['chest', 'back', 'shoulders', 'traps', 'biceps', 'triceps', 'forearms', 'quads', 'hamstrings', 'glutes', 'calves', 'adductors', 'abductors', 'abs'];
const SCORE_KEYS = ['sleep', 'energy', 'stress', 'hunger', 'digestion', 'trainingPerformance', 'cardioAdherence', 'mood', 'motivation', 'soreness'];

function normalizeSharing(value) {
  const src = value && typeof value === 'object' ? value : {};
  const out = {};
  for (const key of SHARING_KEYS) out[key] = typeof src[key] === 'boolean' ? src[key] : DEFAULT_SHARING[key];
  return out;
}

// Which switches the client has actually set (vs. still on their default).
// The app asks once about nutrition while it is undecided.
function decidedSharing(value) {
  const src = value && typeof value === 'object' ? value : {};
  const out = {};
  for (const key of SHARING_KEYS) out[key] = typeof src[key] === 'boolean';
  return out;
}

// The stored switches after a change: what was stored, plus the boolean
// keys in `changes`. Keys never set stay unset, so "not asked yet" survives.
function mergeSharing(stored, changes) {
  const base = stored && typeof stored === 'object' ? stored : {};
  const body = changes && typeof changes === 'object' ? changes : {};
  const out = {};
  for (const key of SHARING_KEYS) {
    if (typeof body[key] === 'boolean') out[key] = body[key];
    else if (typeof base[key] === 'boolean') out[key] = base[key];
  }
  return out;
}

function isoDate(value) {
  if (typeof value !== 'string') return null;
  const m = value.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!m) return null;
  return Number.isNaN(Date.parse(m[1] + 'T00:00:00Z')) ? null : m[1];
}

function num(value, min, max) {
  // Number(null) and Number('') are 0: treat them as "not provided" so a
  // missing value never turns into a real-looking 0.
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (min !== undefined && n < min) return null;
  if (max !== undefined && n > max) return null;
  return Math.round(n * 100) / 100;
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

const { cleanDetail } = require('./checkInDetail');

function sanitizeCheckIn(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const date = isoDate(entry.date);
  if (!date) return null;
  const out = { date };
  for (const key of SCORE_KEYS) {
    const v = num(entry[key], 0, 10);
    if (v !== null) out[key] = v;
  }
  const bw = num(entry.bodyweight, 20, 400);
  if (bw !== null) out.bodyweight = bw;
  const notes = text(entry.notes, 1000);
  if (notes) out.notes = notes;
  const summary = text(entry.summary, 400);
  if (summary) out.summary = summary;
  // Answers to the coach's own check-in questions (sanitizeCheckInSettings).
  if (Array.isArray(entry.answers)) {
    const answers = entry.answers.map(x => ({ q: text(x && x.q, QUESTION_MAX), a: text(x && x.a, 500) }))
      .filter(x => x.q && x.a).slice(0, MAX_QUESTIONS);
    if (answers.length) out.answers = answers;
  }
  // Recovery per muscle, workload per session, nutrition and lifestyle
  // answers (src/checkInDetail.js). Only valid, non-empty answers are kept.
  const detail = cleanDetail(entry.detail);
  if (detail) out.detail = detail;
  return out;
}

// What a coach sets per client for check-ins: how often one is expected and
// up to MAX_QUESTIONS extra questions the client answers with it.
const MAX_QUESTIONS = 8;
const QUESTION_MAX = 140;
// A client's long-term roadmap, set by their coach: up to 12 phases (name,
// start and end date, goal) in date order, and up to 20 dated milestones.
// → the roadmap, or null when nothing valid is in it.
function sanitizeRoadmap(value) {
  if (!value || typeof value !== 'object') return null;
  const phases = (Array.isArray(value.phases) ? value.phases : []).map(ph => {
    const name = text(ph && ph.name, 60);
    const start = isoDate(ph && ph.start);
    const end = isoDate(ph && ph.end);
    if (!name || !start || !end || end < start) return null;
    return { name, start, end, goal: text(ph.goal, 200) };
  }).filter(Boolean).sort((a, b) => a.start.localeCompare(b.start)).slice(0, 12);
  const milestones = (Array.isArray(value.milestones) ? value.milestones : []).map(m => {
    const title = text(m && m.title, 80);
    const date = isoDate(m && m.date);
    return title && date ? { date, title } : null;
  }).filter(Boolean).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 20);
  return phases.length || milestones.length ? { phases, milestones } : null;
}

// A coach's per-client changes to the assigned program's weeks: "do week 3
// again" (repeat) or "a week off after week 5" (pause), plus an optional
// start date. Same rules as the app's src/js/program-timeline.js normalize():
// a repeat needs a week before it, afterWeek 0–52, up to 30 changes in week
// order. → the schedule, or null when there's neither a date nor a change.
const MAX_SCHEDULE_CHANGES = 30;
function sanitizeProgramSchedule(value, programId) {
  if (!value || typeof value !== 'object') return null;
  const seen = new Set();
  const changes = (Array.isArray(value.changes) ? value.changes : []).map((c, i) => {
    // busy: a maintenance copy of the week before it (BU Time-efficient
    // training: keep the top sets, about a third of the volume).
    if (!c || typeof c !== 'object' || !['repeat', 'pause', 'busy'].includes(c.kind)) return null;
    const afterWeek = Number(c.afterWeek);
    if (!Number.isInteger(afterWeek) || afterWeek < (c.kind === 'pause' ? 0 : 1) || afterWeek > 52) return null;
    let id = typeof c.id === 'string' ? c.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) : '';
    if (!id || seen.has(id)) id = `c${i + 1}-${afterWeek}`;
    while (seen.has(id)) id += 'x';
    seen.add(id);
    return { id, kind: c.kind, afterWeek, note: text(c.note, 80).replace(/\s+/g, ' '), order: i };
  }).filter(Boolean)
    .sort((a, b) => a.afterWeek - b.afterWeek || a.order - b.order)
    .slice(0, MAX_SCHEDULE_CHANGES)
    .map(({ order, ...c }) => c);
  const startDate = isoDate(value.startDate) || '';
  if (!startDate && !changes.length) return null;
  return { programId: text(programId || value.programId, 64), startDate, changes };
}

function sanitizeCheckInSettings(value) {
  if (!value || typeof value !== 'object') return null;
  const days = Number(value.everyDays);
  const questions = (Array.isArray(value.questions) ? value.questions : [])
    .map(q => text(q, QUESTION_MAX).replace(/\s+/g, ' ')).filter(Boolean);
  return {
    everyDays: Number.isInteger(days) && days >= 1 && days <= 28 ? days : 7,
    questions: [...new Set(questions)].slice(0, MAX_QUESTIONS),
  };
}

// Validates and trims the phone's snapshot, then drops whatever the client's
// sharing switches exclude. Returns the fields to merge onto the coach doc.
function buildShareFields(snapshot, sharing, now = new Date()) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const allow = normalizeSharing(sharing);
  const fields = {};

  if (allow.checkIns && Array.isArray(s.checkIns)) {
    const checkIns = s.checkIns.map(sanitizeCheckIn).filter(Boolean)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
      .filter((c, i, arr) => i === 0 || c.date !== arr[i - 1].date)
      .slice(0, MAX_CHECKINS);
    fields.checkIns = checkIns;
    fields.lastCheckInAt = checkIns[0] ? checkIns[0].date : null;
    fields.latestCheckInJson = checkIns[0] || null;
  }

  if (allow.bodyweight && Array.isArray(s.bodyweight)) {
    const byDate = new Map();
    for (const e of s.bodyweight) {
      const date = isoDate(e && e.date);
      const weight = num(e && e.weight, 20, 400);
      if (date && weight !== null) byDate.set(date, weight);
    }
    const series = [...byDate.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .slice(-MAX_BODYWEIGHT).map(([date, weight]) => ({ date, weight }));
    fields.bodyweight = series;
    fields.currentBodyweight = series.length ? series[series.length - 1].weight : null;
    fields.weeklyWeightChangePercent = weeklyChangePercent(series);
  }

  if (allow.workouts && s.workouts && typeof s.workouts === 'object') {
    const w = s.workouts;
    const weeks = Array.isArray(w.weekly) ? w.weekly : [];
    fields.weeklyWorkouts = weeks
      .map(x => ({ weekStart: isoDate(x && x.weekStart), count: num(x && x.count, 0, 50) }))
      .filter(x => x.weekStart && x.count !== null)
      .sort((a, b) => (a.weekStart < b.weekStart ? -1 : 1))
      .slice(-MAX_WEEKS);
    fields.workoutsLoggedThisWeek = num(w.thisWeek, 0, 50);
    fields.workoutsWeekStart = isoDate(w.weekStart) || isoDate(now.toISOString());
    fields.compliancePercent = num(s.compliancePercent, 0, 100);
    fields.activeProgramName = text(s.activeProgramName, 120);
    // Which program the client follows and since when, so the coach's
    // schedule shows the client's real weeks (program-timeline.js).
    fields.activeProgramId = text(s.activeProgramId, 120);
    fields.activeProgramStartDate = isoDate(s.activeProgramStartDate);
    // How long sessions take (the phone's session-efficiency.js) and weekly
    // sets per muscle, for the coach's Session time card and alert.
    fields.sessionTimes = sanitizeSessionTimes(w.sessions);
    fields.weeklyMuscleSets = sanitizeMuscleSets(w.muscleSets);
  }

  if (allow.activity && s.activity && typeof s.activity === 'object') {
    // Merged day by day onto what the coach already has, so a new phone
    // without the history doesn't wipe it.
    // (An empty map would replace the coach's copy, so it isn't written.)
    const steps = sanitizeSteps(s.activity.steps);
    if (Object.keys(steps).length) fields.dailySteps = steps;
    fields.stepsGoal = num(s.activity.stepsGoal, 1, 100000);
  }

  return fields;
}

function sanitizeSessionTimes(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).map((x) => {
    const date = isoDate(x && x.date);
    const durationMin = num(x && x.durationMin, 1, 600);
    const sets = num(x && x.sets, 1, 200);
    if (!date || durationMin === null || sets === null) return null;
    const out = { date, durationMin: Math.round(durationMin), sets: Math.round(sets) };
    const minPerSet = num(x.minPerSet, 0, 60);
    if (minPerSet !== null) out.minPerSet = Math.round(minPerSet * 10) / 10;
    const otherMin = num(x.otherMin, 0, 600);
    if (otherMin !== null) out.otherMin = Math.round(otherMin);
    const targetMin = num(x.targetMin, 5, 300);
    if (targetMin !== null) out.targetMin = Math.round(targetMin);
    return out;
  }).filter(Boolean)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .filter((x) => { const k = x.date + ':' + x.durationMin; if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, MAX_SESSION_TIMES);
}

// { 'YYYY-MM-DD': steps }, newest MAX_STEP_DAYS days. A day at 0 is a day
// without a count.
function sanitizeSteps(value) {
  const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const out = {};
  Object.keys(src).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && isoDate(d)).sort().slice(-MAX_STEP_DAYS).forEach(d => {
    const v = num(src[d], 1, 200000);
    if (v !== null) out[d] = Math.round(v);
  });
  return out;
}

function sanitizeMuscleSets(value) {
  const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const out = {};
  for (const m of MUSCLE_KEYS) {
    const v = num(src[m], 0, 100);
    if (v !== null && v > 0) out[m] = Math.round(v * 10) / 10;
  }
  return out;
}

/** Sessions with a target in the last 28 days: { count, avgMin, avgTarget, overMin } or null. */
function sessionLengthSummary(sessionTimes, now = new Date()) {
  const cutoff = new Date(now.getTime() - 28 * 86400000).toISOString().slice(0, 10);
  const withTarget = (Array.isArray(sessionTimes) ? sessionTimes : []).filter(x => x && x.date >= cutoff && x.targetMin);
  if (!withTarget.length) return null;
  const avg = k => withTarget.reduce((n, x) => n + x[k], 0) / withTarget.length;
  const avgMin = Math.round(avg('durationMin'));
  const avgTarget = Math.round(avg('targetMin'));
  return { count: withTarget.length, avgMin, avgTarget, overMin: avgMin - avgTarget };
}

// Percent change per week between the average of the latest 7 days and the
// 7 days before that. Null when there isn't enough data for both windows.
function weeklyChangePercent(series) {
  if (!Array.isArray(series) || series.length < 2) return null;
  const last = Date.parse(series[series.length - 1].date + 'T00:00:00Z');
  const day = 86400000;
  const avg = (from, to) => {
    const pts = series.filter(p => {
      const t = Date.parse(p.date + 'T00:00:00Z');
      return t > last - to * day && t <= last - from * day;
    });
    return pts.length ? pts.reduce((s, p) => s + p.weight, 0) / pts.length : null;
  };
  const recent = avg(0, 7);
  const prior = avg(7, 14);
  if (recent === null || prior === null || !prior) return null;
  return Math.round(((recent - prior) / prior) * 10000) / 100;
}

// Monday (UTC) of the week containing `date`, as YYYY-MM-DD.
function weekStartOf(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

function daysBetween(fromIso, now) {
  const t = Date.parse(String(fromIso).slice(0, 10) + 'T00:00:00Z');
  if (Number.isNaN(t)) return null;
  const today = Date.parse(now.toISOString().slice(0, 10) + 'T00:00:00Z');
  return Math.floor((today - t) / 86400000);
}

// YYYY-MM-DD of a Firestore Timestamp, Date or ISO string; null otherwise.
function dayOf(ts) {
  const d = ts && typeof ts.toDate === 'function' ? ts.toDate()
    : ts && typeof ts._seconds === 'number' ? new Date(ts._seconds * 1000)
      : ts instanceof Date || typeof ts === 'string' ? new Date(ts) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

// The date of a check-in this share brings that the coach hasn't been told
// about, or null. `roster` is the coach's copy before the share, `fields` what
// buildShareFields returned. Every share resends the last 12 check-ins, so only
// a date newer than the last one seen counts: editing a check-in, a new phone
// or switching sharing off and on says nothing new. Old ones synced late (over
// a week) and ones from before the client joined stay quiet too.
function newCheckInDate(roster, fields, now = new Date()) {
  const date = isoDate(fields && fields.lastCheckInAt);
  if (!date) return null;
  const r = roster && typeof roster === 'object' ? roster : {};
  const age = daysBetween(date, now);
  if (age > NEW_CHECKIN_MAX_AGE_DAYS || age < -1) return null; // -1: the client's day can be ahead of UTC
  const known = [isoDate(r.lastCheckInNotifiedDate), isoDate(String(r.lastCheckInAt || '').slice(0, 10))].filter(Boolean).sort().pop();
  if (known) return date > known ? date : null;
  const linkedOn = dayOf(r.acceptedAt);
  return linkedOn && date < linkedOn ? null : date;
}

// Explainable roster alerts, computed at read time so "days since check-in"
// stays current. Only uses data the client actually shared: a missing field
// never raises an alert (the old app treated missing compliance as 0% and
// flagged every client).
function computeClientAlerts(doc, now = new Date()) {
  const d = doc && typeof doc === 'object' ? doc : {};
  const alerts = [];
  if (d.status && d.status !== 'active') return { alerts, alertStatus: 'ok' };

  // Check-ins are judged against the frequency the coach set for this client
  // (7 days unless changed): due once it has passed, missed 3 days later.
  // Daily clients get until the day after, so they aren't flagged every morning.
  const every = (sanitizeCheckInSettings(d.checkInSettings) || { everyDays: 7 }).everyDays;
  const dueAfter = Math.max(every, 2);
  const missedAfter = every + MISSED_CHECKIN_GRACE_DAYS;
  if (d.lastCheckInAt) {
    const days = daysBetween(d.lastCheckInAt, now);
    const reason = `${days} days since last check-in`;
    if (days !== null && days >= missedAfter) alerts.push({ id: 'missed_checkin', severity: 'action', label: 'Missed check-in', reason });
    else if (days !== null && days >= dueAfter) alerts.push({ id: 'missed_checkin', severity: 'watch', label: 'Check-in due', reason });
  } else if (normalizeSharing(d.sharing).checkIns) {
    // Linked, sharing check-ins, and none has ever arrived.
    const linkedOn = dayOf(d.acceptedAt);
    const days = linkedOn ? daysBetween(linkedOn, now) : null;
    if (days !== null && days >= dueAfter) {
      alerts.push({ id: 'missed_checkin', severity: days >= missedAfter ? 'action' : 'watch', label: 'No check-in yet', reason: `None shared, linked ${days} days ago` });
    }
  }

  const compliance = Number(d.compliancePercent);
  if (d.compliancePercent !== null && d.compliancePercent !== undefined && Number.isFinite(compliance)) {
    if (compliance < 65) alerts.push({ id: 'low_compliance', severity: 'action', label: 'Low compliance', reason: `${Math.round(compliance)}% adherence` });
    else if (compliance < 80) alerts.push({ id: 'low_compliance', severity: 'watch', label: 'Low compliance', reason: `${Math.round(compliance)}% adherence` });
  }

  const change = Number(d.weeklyWeightChangePercent);
  if (d.weeklyWeightChangePercent !== null && d.weeklyWeightChangePercent !== undefined && Number.isFinite(change)) {
    const abs = Math.abs(change);
    const reason = `${change > 0 ? '+' : ''}${change.toFixed(2)}% this week`;
    if (abs >= 1.25) alerts.push({ id: 'rapid_weight_change', severity: 'action', label: 'Rapid weight change', reason });
    else if (abs >= 0.8) alerts.push({ id: 'rapid_weight_change', severity: 'watch', label: 'Fast weight change', reason });
  }

  // Workouts only count if the snapshot is from this week; a stale snapshot
  // says nothing about this week, and the check-in rule already covers silence.
  const thisWeek = weekStartOf(now);
  const dow = (now.getUTCDay() + 6) % 7; // 0 = Monday
  if (d.workoutsWeekStart === thisWeek && Number(d.workoutsLoggedThisWeek) === 0 && dow >= 3) {
    alerts.push({ id: 'no_workout_logs', severity: 'watch', label: 'No workouts logged', reason: '0 sessions logged this week' });
  }

  // BU Time-efficient training: sessions keep running well past what the
  // plan or the client's time budget allows (3+ recent sessions).
  const length = sessionLengthSummary(d.sessionTimes, now);
  if (length && length.count >= 3 && length.overMin >= 15 && length.avgMin >= length.avgTarget * 1.25) {
    alerts.push({ id: 'long_sessions', severity: 'watch', label: 'Sessions running long', reason: `Averaging ${length.avgMin} min, target ${length.avgTarget} min` });
  }

  if (d.sharedAt || d.lastSharedAt) {
    const days = daysBetween(d.lastSharedAt || d.sharedAt, now);
    if (days !== null && days >= 14 && !alerts.some(a => a.id === 'missed_checkin')) {
      alerts.push({ id: 'no_sync', severity: 'watch', label: 'No recent activity', reason: `App not opened for ${days} days` });
    }
  }

  const rank = { action: 0, watch: 1 };
  alerts.sort((a, b) => rank[a.severity] - rank[b.severity] || a.label.localeCompare(b.label));
  const alertStatus = alerts.some(a => a.severity === 'action') ? 'action' : alerts.length ? 'watch' : 'ok';
  return { alerts: alerts.slice(0, 4), alertStatus };
}

// ── Coach program library ────────────────────────────────────────────────────
// Stored as "pocketcoach.program/2" (src/programs/model.js, shared with the
// app): weeks → days (weekday + label) → rows with sets, rep range, RIR,
// last-set RIR, rest and type. Older saves ({ name, days: { Mon: [...] } },
// sometimes plain exercise-name strings) read as one repeating week.

const programModel = require('./programs/model');

// v2 program + the counts the lists show, plus `days` (week 1 as the old
// { Mon: [...] } map) for app builds that only read that.
function sanitizeCoachProgram(program) {
  const p = programModel.readProgram(program);
  if (!p) return null;
  const s = programModel.stats(p);
  return { ...p, exerciseCount: s.exerciseCount, weekCount: s.weekCount, dayCount: s.dayCount, days: programModel.toV1Days(p) };
}

// True when the body is the old single-week shape (no weeks, no schema).
function isV1ProgramBody(body) {
  return !!(body && typeof body === 'object' && !body.schema && !Array.isArray(body.weeks));
}

// Converts a coach program into the app's program format (same shape the
// premium library uses) so the client can import it with one tap.
function toClientProgram(program, meta = {}) {
  const p = programModel.readProgram(program);
  if (!p) return null;
  return programModel.toLibrary(p, {
    id: `coach-${slugify(meta.coachUsername)}-${slugify(meta.programId || p.name)}`,
    coachUsername: meta.coachUsername,
    rev: meta.rev,
  });
}

function slugify(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'ex';
}

function sanitizeMacroTargets(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const [key, max] of [['calories', 10000], ['protein', 1000], ['carbs', 2000], ['fat', 1000]]) {
    const v = num(value[key], 0, max);
    if (v === null) return null;
    out[key] = Math.round(v);
  }
  return out;
}

// A coach's macro plan by day type: grams per day type (calories derived from
// them) and which day type each weekday is, so the client's Macros tab can
// pick today's target on its own. Training is required; the others are
// optional (the client falls back to training). A weekday without a valid
// day type stays null, meaning the client picks that day by hand.
const MACRO_DAY_TYPES = ['training', 'rest', 'high', 'low'];
const MACRO_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function sanitizeMacroDay(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const [key, max] of [['protein', 1000], ['carbs', 2000], ['fat', 1000]]) {
    const v = num(value[key], 0, max);
    if (v === null) return null;
    out[key] = Math.round(v);
  }
  out.calories = out.protein * 4 + out.carbs * 4 + out.fat * 9;
  return out.calories > 0 ? out : null;
}

function sanitizeMacroPlan(value) {
  if (!value || typeof value !== 'object') return null;
  const days = {};
  for (const type of MACRO_DAY_TYPES) {
    const raw = value.days && value.days[type];
    if (raw == null) continue;
    const day = sanitizeMacroDay(raw);
    if (!day) return null; // a half-filled day is a mistake, not "skip this day"
    days[type] = day;
  }
  if (!days.training) return null;
  const schedule = {};
  for (const wd of MACRO_WEEKDAYS) {
    const type = value.schedule && value.schedule[wd];
    schedule[wd] = days[type] ? type : null;
  }
  const note = typeof value.note === 'string' ? value.note.trim().slice(0, 300) : '';
  return { days, schedule, note };
}

module.exports = {
  sanitizeRoadmap,
  sanitizeProgramSchedule,
  sanitizeCheckInSettings,
  SHARING_KEYS,
  SHARE_FIELDS,
  DEFAULT_SHARING,
  normalizeSharing,
  decidedSharing,
  photosAllowed,
  workoutLogsAllowed,
  workoutNotesAllowed,
  sanitizeSteps,
  mergeSharing,
  buildShareFields,
  computeClientAlerts,
  newCheckInDate,
  sanitizeSessionTimes,
  sanitizeMuscleSets,
  sessionLengthSummary,
  weeklyChangePercent,
  weekStartOf,
  sanitizeCoachProgram,
  isV1ProgramBody,
  toClientProgram,
  sanitizeMacroTargets,
  sanitizeMacroPlan,
  MACRO_DAY_TYPES,
  MACRO_WEEKDAYS,
};
