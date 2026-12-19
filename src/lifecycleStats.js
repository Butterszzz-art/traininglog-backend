// Stats for the weekly recap and monthly summary emails. Pure: data in,
// numbers out, so it runs under `node --test` with plain fixtures.
//
// The rules match the app's Home "Last week" recap (TrainingLog-mobile
// src/js/weekly-recap.js, buildWeeklyRecap) so the email and the app never
// disagree:
//   - a set counts when it has reps or weight and isn't marked skipped;
//   - weights are normalised to kg (entry.unit === 'lb' converts);
//   - volume = Σ kg × reps; sessions = distinct training days; sets on a
//     2:1 cable machine count half the stack (src/cableRatio.js, optional
//     `factors` from the user's synced machines);
//   - e1RM = w × (1 + reps/30) (w itself for a single), and a PR is a best
//     e1RM this period above the best before it (needs history to compare);
//   - weeks run Monday–Sunday.
// Days are calendar days in Europe/Amsterdam (EU-first app), except when the
// workout itself carries a plain YYYY-MM-DD date, which wins.
'use strict';

const { entryFactor } = require('./cableRatio');

const LB_TO_KG = 0.45359237;
const DEFAULT_TZ = 'Europe/Amsterdam';

const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const toKg = (w, unit) => (unit === 'lb' ? w * LB_TO_KG : w);
const e1rm = (w, r) => (!(w > 0) || !(r > 0) ? 0 : r === 1 ? w : w * (1 + r / 30));

// ── Dates (YYYY-MM-DD keys) ────────────────────────────────────────────────

const keyFormatters = new Map();
function dayKeyFor(value, tz = DEFAULT_TZ) {
  if (value == null || value === '') return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  if (!keyFormatters.has(tz)) keyFormatters.set(tz, new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }));
  return keyFormatters.get(tz).format(d); // en-CA formats as YYYY-MM-DD
}

function addDays(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

function weekday(key) { // Mon=0 … Sun=6
  const [y, m, d] = key.split('-').map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

function mondayOf(key) { return addDays(key, -weekday(key)); }

/** Last full Monday–Sunday week before `now`. */
function previousWeek(now = new Date(), tz = DEFAULT_TZ) {
  const thisMonday = mondayOf(dayKeyFor(now, tz));
  return { start: addDays(thisMonday, -7), end: addDays(thisMonday, -1) };
}

function monthRange(year, month) { // month 1-12
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { start, end, key: start.slice(0, 7) };
}

/** The calendar month before `now`, and the one before that. */
function previousMonths(now = new Date(), tz = DEFAULT_TZ) {
  const [y, m] = dayKeyFor(now, tz).split('-').map(Number);
  const last = m === 1 ? [y - 1, 12] : [y, m - 1];
  const before = last[1] === 1 ? [last[0] - 1, 12] : [last[0], last[1] - 1];
  return { month: monthRange(...last), prevMonth: monthRange(...before) };
}

// ── Workouts ───────────────────────────────────────────────────────────────

/**
 * Normalises users/{uid}/workouts docs (already expanded with
 * readStoredWorkout) to { day, log }.
 * @param {{date?: string, workout?: object}[]} docs
 */
function normalizeWorkouts(docs, tz = DEFAULT_TZ) {
  return (docs || []).map(doc => {
    const w = doc?.workout && typeof doc.workout === 'object' ? doc.workout : {};
    const day = dayKeyFor(w.date, tz) || dayKeyFor(doc?.date, tz);
    if (!day) return null;
    const out = { day, log: Array.isArray(w.log) ? w.log : [] };
    if (w._sessionCtx && typeof w._sessionCtx === 'object') out._sessionCtx = w._sessionCtx;
    return out;
  }).filter(Boolean);
}

function eachSet(workouts, start, end, fn) {
  for (const w of workouts) {
    if (w.day < start || w.day > end) continue;
    for (const entry of w.log) {
      if (!entry || !entry.exercise) continue;
      const reps = Array.isArray(entry.repsArray) ? entry.repsArray : [];
      const weights = Array.isArray(entry.weightsArray) ? entry.weightsArray : [];
      const skipped = Array.isArray(entry.skippedArray) ? entry.skippedArray : [];
      const unit = entry.unit === 'lb' ? 'lb' : 'kg';
      const n = Math.max(reps.length, weights.length);
      if (n === 0) {
        // Legacy entries with only a set count and no per-set arrays.
        for (let i = 0; i < num(entry.sets); i++) fn({ day: w.day, workout: w, entry, unit, reps: 0, kg: 0 });
        continue;
      }
      for (let i = 0; i < n; i++) {
        if (skipped[i] === true) continue;
        const r = num(reps[i]);
        const wt = num(weights[i]);
        if (r <= 0 && wt <= 0) continue;
        fn({ day: w.day, workout: w, entry, unit, reps: r, kg: toKg(wt, unit) });
      }
    }
  }
}

function trainingTotals(workouts, start, end, factors = null) {
  const days = new Set();
  const units = { kg: 0, lb: 0 };
  let sets = 0, volumeKg = 0;
  // A workout with no counted sets (cardio-only note, empty log) still
  // counts as a session: the user showed up.
  for (const w of workouts) if (w.day >= start && w.day <= end) days.add(w.day);
  eachSet(workouts, start, end, s => {
    sets++;
    units[s.unit]++;
    volumeKg += s.kg * s.reps * (factors ? entryFactor(factors, s.entry, s.workout) : 1);
  });
  return { sessions: days.size, sets, volumeKg, unit: units.lb > units.kg ? 'lb' : 'kg' };
}

/** Best lift per exercise in [start, end] vs the best before `start`. */
function topLifts(workouts, start, end) {
  const best = {};
  const prior = {};
  for (const w of workouts) {
    if (w.day > end) continue;
    for (const entry of w.log) {
      if (!entry || !entry.exercise) continue;
      const key = String(entry.exercise).trim().toLowerCase();
      const reps = Array.isArray(entry.repsArray) ? entry.repsArray : [];
      const weights = Array.isArray(entry.weightsArray) ? entry.weightsArray : [];
      const skipped = Array.isArray(entry.skippedArray) ? entry.skippedArray : [];
      const unit = entry.unit === 'lb' ? 'lb' : 'kg';
      for (let i = 0; i < reps.length; i++) {
        if (skipped[i] === true) continue;
        const r = num(reps[i]);
        const kg = toKg(num(weights[i]), unit);
        const e = e1rm(kg, r);
        if (!e) continue;
        if (w.day < start) prior[key] = Math.max(prior[key] || 0, e);
        else if (!best[key] || e > best[key].e1rmKg) best[key] = { exercise: String(entry.exercise).trim(), kg, reps: r, unit, e1rmKg: e };
      }
    }
  }
  return Object.entries(best).map(([key, b]) => {
    const prev = prior[key] || 0;
    return { ...b, priorE1rmKg: prev || null, isPR: prev > 0 && b.e1rmKg > prev + 0.01 };
  }).sort((a, b) => (b.isPR - a.isPR) || (b.e1rmKg - a.e1rmKg));
}

/** Consecutive Monday–Sunday weeks with ≥1 session, ending with `weekStart`'s week. */
function weekStreak(workouts, weekStart) {
  const weeks = new Set(workouts.map(w => mondayOf(w.day)));
  let streak = 0;
  for (let m = weekStart; weeks.has(m); m = addDays(m, -7)) streak++;
  return streak;
}

function lastWorkoutDay(workouts) {
  return workouts.reduce((max, w) => (!max || w.day > max ? w.day : max), null);
}

// ── Bodyweight (syncItems store "bodyweightLog") ───────────────────────────

/** [{ date, weight, unit?, weightKg? }] → [{ day, kg }] oldest first. */
function normalizeBodyweight(entries, tz = DEFAULT_TZ) {
  return (entries || []).map(e => {
    const day = dayKeyFor(e?.date, tz);
    const kg = e?.weightKg != null ? num(e.weightKg) : toKg(num(e?.weight), e?.unit);
    return day && kg > 0 ? { day, kg } : null;
  }).filter(Boolean).sort((a, b) => a.day.localeCompare(b.day));
}

function bodyweightPeriod(entries, start, end) {
  const inRange = entries.filter(e => e.day >= start && e.day <= end);
  if (!inRange.length) return null;
  const avgKg = inRange.reduce((s, e) => s + e.kg, 0) / inRange.length;
  return { entries: inRange.length, avgKg, startKg: inRange[0].kg, endKg: inRange[inRange.length - 1].kg };
}

// ── Period summaries ───────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {{day, log}[]} o.workouts   normalised, should reach back ~6 months
 *                                    so PRs and the streak have history
 * @param {{start, end}} o.week
 */
function buildWeeklyStats({ workouts, week, factors = null }) {
  const totals = trainingTotals(workouts, week.start, week.end, factors);
  const prevWeek = { start: addDays(week.start, -7), end: addDays(week.start, -1) };
  const prev = trainingTotals(workouts, prevWeek.start, prevWeek.end, factors);
  const lifts = topLifts(workouts, week.start, week.end);
  const prs = lifts.filter(l => l.isPR);
  return {
    week,
    ...totals,
    prevSessions: prev.sessions,
    prevVolumeKg: prev.volumeKg,
    prs,
    prCount: prs.length,
    topLifts: lifts.slice(0, 3),
    streakWeeks: totals.sessions > 0 ? weekStreak(workouts, week.start) : 0,
    lastWorkoutDay: lastWorkoutDay(workouts.filter(w => w.day <= week.end)),
  };
}

function buildMonthlyStats({ workouts, bodyweight = [], month, prevMonth, factors = null }) {
  const current = trainingTotals(workouts, month.start, month.end, factors);
  const previous = trainingTotals(workouts, prevMonth.start, prevMonth.end, factors);
  const prs = topLifts(workouts, month.start, month.end).filter(l => l.isPR);
  const bwNow = bodyweightPeriod(bodyweight, month.start, month.end);
  const bwPrev = bodyweightPeriod(bodyweight, prevMonth.start, prevMonth.end);
  return {
    month, prevMonth, current, previous, prs, prCount: prs.length,
    bodyweight: bwNow ? {
      ...bwNow,
      prevAvgKg: bwPrev ? bwPrev.avgKg : null,
      // Month average vs last month's average when both exist; otherwise
      // first → last weigh-in of this month.
      changeKg: bwPrev ? bwNow.avgKg - bwPrev.avgKg : (bwNow.entries > 1 ? bwNow.endKg - bwNow.startKg : null),
    } : null,
  };
}

// One short, honest line for the top of the weekly email.
function weeklyNudge(s) {
  if (s.sessions === 0) {
    return 'Quiet week — that happens. One short session this week is enough to get the ball rolling again.';
  }
  if (s.prCount > 1) return `${s.prCount} new personal records last week. Whatever you're doing, keep doing it.`;
  if (s.prCount === 1) return `New personal record on ${s.prs[0].exercise}. Nice work — try to match the effort this week.`;
  if (s.streakWeeks >= 4) return `${s.streakWeeks} weeks in a row now. Consistency like this is what builds results.`;
  if (s.prevSessions > 0 && s.sessions > s.prevSessions) return `${s.sessions - s.prevSessions} more session${s.sessions - s.prevSessions === 1 ? '' : 's'} than the week before. Good momentum.`;
  if (s.prevSessions > s.sessions) return 'A little lighter than the week before. Plan your sessions for this week now so they actually happen.';
  return 'Solid week. Aim to beat one number from last week — a rep, a set or a little more weight.';
}

module.exports = {
  LB_TO_KG, DEFAULT_TZ,
  dayKeyFor, addDays, mondayOf, previousWeek, previousMonths, monthRange,
  normalizeWorkouts, trainingTotals, topLifts, weekStreak, lastWorkoutDay,
  normalizeBodyweight, bodyweightPeriod,
  buildWeeklyStats, buildMonthlyStats, weeklyNudge,
};
