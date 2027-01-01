// A coach reading a client's cardio and steps (src/routes/coachActivity.js),
// and the steps in the client's share (src/coachShare.js).
'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { createCoachActivityRouter, sanitizeCardio } = require('../src/routes/coachActivity');
const cs = require('../src/coachShare');

const store = new Map();
const snapOf = p => ({ id: p.split('/').pop(), exists: store.has(p), data: () => store.get(p), get: f => (store.get(p) || {})[f] });
const db = {
  collection: coll => ({
    doc: id => ({ get: async () => snapOf(`${coll}/${id}`) }),
    where: (f, _op, v) => ({ get: async () => ({ docs: [...store.keys()].filter(k => k.startsWith(coll + '/')).map(snapOf).filter(d => d.get(f) === v) }) }),
  }),
};
let server;
let base;
before(async () => {
  const app = express();
  app.use((req, _res, next) => { req.user = req.headers['x-user']; next(); });
  app.use('/a', createCoachActivityRouter({
    db, resolveCallerUid: async u => u || null, now: () => new Date('2026-12-22T12:00:00Z'),
    sendError: (res, s, code, message) => res.status(s).json({ success: false, error: { code, message } }),
    sendSuccess: (res, s, d) => res.status(s).json({ success: true, ...d }),
  }));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/a/`;
});
after(() => server.close());
const read = async (coach, path) => { const r = await fetch(base + path, { headers: { 'x-user': coach } }); return { status: r.status, body: await r.json() }; };
const cardio = (id, data, extra) => store.set('users/client1/syncItems/' + id, { store: 'cardioLog', data: JSON.stringify(data), ...extra });

beforeEach(() => {
  store.clear();
  store.set('coaches/coach1/clients/client1', { status: 'active', dailySteps: { '2026-12-21': 9000, '2026-01-01': 5000 }, stepsGoal: 8000, lastSharedAt: '2026-12-21' });
  store.set('users/client1/coachInvites/coach1', { status: 'active' });
  store.set('users/client1', { coachSharing: { activity: true } });
  cardio('a', { date: '2026-12-20', type: 'run', duration: 30, distance: 5, calories: 300, heartRate: 150, intensity: 'hard', notes: 'SECRET' });
});

test('needs the link and its own yes; full workouts alone is not enough', async () => {
  for (const sharing of [undefined, {}, { workouts: true, workoutLogs: true }, { activity: false }]) {
    store.set('users/client1', { coachSharing: sharing });
    const r = await read('coach1', 'client1');
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.error.code, 'coach.activity_not_shared');
  }
  store.set('users/client1', { coachSharing: { activity: true, workouts: false } });
  assert.strictEqual((await read('coach1', 'client1')).status, 200);
  assert.strictEqual((await read('coach2', 'client1')).status, 404);
  store.set('users/client1/coachInvites/coach1', { status: 'pending' });
  assert.strictEqual((await read('coach1', 'client1')).status, 404);
});

test('cardio in the window without notes, deleted or broken entries; steps by day', async () => {
  cardio('b', { date: '2026-12-21', type: 'walk', duration: 45, intensity: 'moderate', source: 'activity-sync' });
  cardio('c', { date: '2026-12-21', type: 'gone', duration: 45 }, { deleted: true });
  cardio('d', { date: '2025-12-21', type: 'old', duration: 45 });
  store.set('users/client1/syncItems/e', { store: 'cardioLog', data: '{broken' });
  store.set('users/client1/syncItems/f', { store: 'foodLog', data: JSON.stringify({ date: '2026-12-21', type: 'food', duration: 1 }) });
  const { activity } = (await read('coach1', 'client1')).body;
  assert.deepStrictEqual(activity.cardio.map(c => [c.type, c.duration, c.intensity, c.fromTracker]), [['walk', 45, null, true], ['run', 30, 'hard', false]]);
  assert.ok(!JSON.stringify(activity).includes('SECRET'));
  assert.deepStrictEqual(activity.steps, { '2026-12-21': 9000 });
  assert.strictEqual(activity.stepsGoal, 8000);
  assert.strictEqual(activity.stepsAsOf, '2026-12-21');
  assert.strictEqual(sanitizeCardio({ date: '2026-12-21', type: 'session_complete' }), null);
});

test('steps are copied only with the switch on, and cleared with it', () => {
  const snapshot = { activity: { steps: { '2026-12-21': '9000.4', '2026-12-20': 0, '2026-12-19': -5, 'x.y': 3, '2026-13-40': 9 }, stepsGoal: 8000 } };
  assert.deepStrictEqual(cs.buildShareFields(snapshot, { activity: true }), { dailySteps: { '2026-12-21': 9000 }, stepsGoal: 8000 });
  assert.strictEqual(cs.buildShareFields(snapshot, {}).dailySteps, undefined);
  // A new phone without counts must not empty the coach's copy.
  assert.ok(!('dailySteps' in cs.buildShareFields({ activity: { steps: {} } }, { activity: true })));
  assert.deepStrictEqual(cs.SHARE_FIELDS.activity, ['dailySteps', 'stepsGoal']);
});
