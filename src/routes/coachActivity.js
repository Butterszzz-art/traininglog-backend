// A coach reading a client's cardio sessions and daily steps, for the
// Training tab in the coach dashboard. Only while the client's "Cardio and
// steps" switch (coachSharing.activity) is on and the link is active on both
// sides; checked on every request, like coachWorkouts.js.
//
// Cardio is the client's own synced log (users/{uid}/syncItems, store
// 'cardioLog'), read live. Steps only exist on the phone, so they arrive with
// the client's share and sit on the roster doc (coachShare.js dailySteps);
// switching sharing off deletes them. Cardio notes are not sent.
//
// Mounted at /api/coach/activity (coach plan required):
//   GET /:clientUid?days=84
//     → { activity: { from, to, stepsAsOf, stepsGoal, steps: { date: n }, cardio: [...newest first] } }
'use strict';

const express = require('express');
const { normalizeSharing, sanitizeSteps } = require('../coachShare');
const { checkClientAccess } = require('./coachWorkouts');

const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DAY_MS = 86400000;
const DEFAULT_DAYS = 84;
const MAX_DAYS = 180;
const MAX_CARDIO = 500;
const INTENSITIES = ['low', 'light', 'easy', 'moderate', 'hard', 'high', 'vigorous', 'max'];

function num(v, min, max) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n * 100) / 100 : null;
}

/** One cardio log entry as the coach sees it, or null. */
function sanitizeCardio(e) {
  if (!e || typeof e !== 'object') return null;
  const m = typeof e.date === 'string' ? e.date.match(/^\d{4}-\d{2}-\d{2}/) : null;
  const duration = num(e.duration, 0.1, 1440);
  if (!m || Number.isNaN(Date.parse(m[0] + 'T00:00:00Z')) || duration === null) return null;
  // Tracker workouts are stored as 'moderate' whatever they were
  // (activity-sync-bridge.js), so that isn't an answer from the client.
  const fromTracker = !!e.source;
  const intensity = String(e.intensity || '').toLowerCase();
  return {
    date: m[0],
    type: typeof e.type === 'string' ? e.type.trim().slice(0, 40) : '',
    duration,
    distance: num(e.distance, 0.01, 2000),
    calories: num(e.calories, 1, 20000),
    heartRate: num(e.heartRate, 30, 250),
    intensity: !fromTracker && INTENSITIES.includes(intensity) ? intensity : null,
    fromTracker,
  };
}

async function loadActivity({ db, clientUid, roster, now, days }) {
  const iso = ms => new Date(ms).toISOString().slice(0, 10);
  const from = iso(now.getTime() - (days - 1) * DAY_MS);
  // A client east of UTC can already be on tomorrow's date.
  const to = iso(now.getTime() + DAY_MS);
  const within = d => d >= from && d <= to;
  const snap = await db.collection(`users/${clientUid}/syncItems`).where('store', '==', 'cardioLog').get();
  const cardio = snap.docs.filter(d => !d.get('deleted')).map(d => {
    try { return sanitizeCardio(JSON.parse(d.get('data'))); } catch { return null; }
  }).filter(e => e && within(e.date)).sort((a, b) => b.date.localeCompare(a.date)).slice(0, MAX_CARDIO);
  // The roster keeps every day ever shared; sanitizeSteps() keeps the newest.
  const steps = {};
  Object.entries(sanitizeSteps(roster.dailySteps)).forEach(([d, n]) => { if (within(d)) steps[d] = n; });
  // The day of the last share was still going when its count was sent.
  const stepsAsOf = /^\d{4}-\d{2}-\d{2}$/.test(roster.lastSharedAt || '') ? roster.lastSharedAt : null;
  return { from, to, stepsAsOf, stepsGoal: num(roster.stepsGoal, 1, 100000), steps, cardio };
}

function createCoachActivityRouter({ db, sendError, sendSuccess, resolveCallerUid, now = () => new Date() }) {
  const router = express.Router();

  router.get('/:clientUid', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const clientUid = String(req.params.clientUid || '').trim();
    if (!UID_RE.test(clientUid)) return sendError(res, 422, 'coach.invalid_client', 'Invalid client id.');
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || DEFAULT_DAYS, 7), MAX_DAYS);
    try {
      const coachUid = await resolveCallerUid(req.user);
      if (!coachUid) return sendError(res, 409, 'coach.not_migrated', 'Your account needs to complete migration first. Contact support.');
      const access = await checkClientAccess(db, coachUid, clientUid, s => normalizeSharing(s).activity === true,
        { code: 'coach.activity_not_shared', message: 'This client hasn’t shared their cardio and steps with you.' });
      if (!access.ok) return sendError(res, access.status, access.code, access.message);
      const activity = await loadActivity({ db, clientUid, roster: access.roster, now: now(), days });
      return sendSuccess(res, 200, { activity });
    } catch (err) {
      console.error('GET /api/coach/activity/:clientUid failed:', err);
      return sendError(res, 500, 'coach.server_error', 'Could not load this client’s cardio and steps.');
    }
  });

  return router;
}

module.exports = { createCoachActivityRouter, sanitizeCardio };
