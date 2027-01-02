// A coach reading a client's full workout log (src/routes/coachWorkouts.js):
// who may read it, and what leaves the server.
'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { createCoachWorkoutsRouter, sanitizeSession } = require('../src/routes/coachWorkouts');
const { workoutLogsAllowed, decidedSharing, mergeSharing } = require('../src/coachShare');
const { compactWorkout, WORKOUT_FORMAT } = require('../workoutFormat');

const store = new Map();
const snapOf = path => {
  const data = store.get(path);
  return { id: path.split('/').pop(), exists: data !== undefined, data: () => data, get: f => (data || {})[f] };
};
const db = {
  collection: coll => {
    const q = { from: null, max: Infinity };
    const api = {
      doc: id => ({ get: async () => snapOf(`${coll}/${id}`) }),
      where: (_f, op, v) => { assert.strictEqual(op, '>='); q.from = v; return api; },
      orderBy: () => api,
      limit: n => { q.max = n; return api; },
      get: async () => ({
        docs: [...store.keys()].filter(k => k.startsWith(coll + '/')).map(snapOf)
          .filter(d => !q.from || d.get('date') >= q.from)
          .sort((a, b) => String(b.get('date')).localeCompare(String(a.get('date')))).slice(0, q.max),
      }),
    };
    return api;
  },
};

let server;
let base;
before(async () => {
  const app = express();
  app.use((req, _res, next) => { req.user = req.headers['x-user']; next(); });
  app.use('/log', createCoachWorkoutsRouter({
    db,
    sendError: (res, s, code, message) => res.status(s).json({ success: false, error: { code, message } }),
    sendSuccess: (res, s, d) => res.status(s).json({ success: true, ...d }),
    resolveCallerUid: async u => u || null,
    now: () => new Date('2026-12-22T12:00:00Z'),
  }));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/log/`;
});
after(() => server.close());

const read = async (coach, path) => {
  const r = await fetch(base + path, { headers: coach ? { 'x-user': coach } : {} });
  return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() };
};
const link = (roster = 'active', invite = 'active') => {
  store.set('coaches/coach1/clients/client1', { status: roster });
  store.set('users/client1/coachInvites/coach1', { status: invite });
};
const share = coachSharing => store.set('users/client1', coachSharing ? { coachSharing } : {});
const entry = (exercise, sets, extra = {}) => ({
  exercise, unit: 'kg', repsArray: sets.map(s => s[1]), weightsArray: sets.map(s => s[0]),
  rirArray: sets.map(s => (s[2] === undefined ? null : s[2])), completedArray: sets.map(() => false), ...extra,
});
const save = (id, date, workout, uid = 'client1') => store.set(`users/${uid}/workouts/${id}`, { date: `${date}T00:00:00.000Z`, title: 'Workout', workout: { id, date, ...workout } });

beforeEach(() => {
  store.clear();
  save('w1', '2026-12-21', { title: 'Lower A', log: [entry('Hack Squat', [[100, 8, 2], [90, 10]])] });
});

test('needs an active link on both sides and an explicit yes', async () => {
  share({ workoutLogs: true });
  assert.strictEqual((await read('coach1', 'client1')).status, 404);
  link('pending', 'pending');
  assert.strictEqual((await read('coach1', 'client1')).status, 404);
  link('active', 'pending');
  assert.strictEqual((await read('coach1', 'client1')).status, 404);

  link();
  for (const sharing of [null, {}, { workouts: true }, { workoutLogs: false }, { workoutLogs: 'true' }, { workoutLogs: true, workouts: false }]) {
    share(sharing);
    const r = await read('coach1', 'client1');
    assert.strictEqual(r.status, 403, JSON.stringify(sharing));
    assert.strictEqual(r.body.error.code, 'coach.workout_log_not_shared');
    assert.strictEqual(r.body.log, undefined);
  }

  share({ workoutLogs: true });
  const ok = await read('coach1', 'client1');
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.cache, 'no-store');
  assert.deepStrictEqual(ok.body.log.sessions.map(s => s.id), ['w1']);

  assert.strictEqual((await read('coach2', 'client1')).status, 404, 'another coach');
  share({ workoutLogs: false });
  assert.strictEqual((await read('coach1', 'client1')).status, 403, 'revoked on the next request');
  assert.strictEqual((await read('', 'client1')).status, 409);
  assert.strictEqual((await read('coach1', 'a%2Fb')).status, 422);
});

test('returns the window newest first, reads compact storage, skips empty days', async () => {
  link(); share({ workoutLogs: true });
  save('old', '2026-09-01', { log: [entry('Hack Squat', [[80, 8]])] });
  save('w0', '2026-12-14', { log: [entry('Hack Squat', [[95, 8]])] });
  save('tomorrow', '2026-12-23', { log: [entry('Hack Squat', [[101, 8]])] });
  save('future', '2027-01-05', { log: [entry('Hack Squat', [[200, 8]])] });
  save('empty', '2026-12-20', { log: [] });
  save('other', '2026-12-20', { log: [entry('Curl', [[10, 8]])] }, 'client2');
  const w = { id: 'packed', date: '2026-12-16', log: [entry('Leg Press', [[200, 12]])] };
  const packed = compactWorkout(w);
  assert.strictEqual(packed.format, WORKOUT_FORMAT);
  store.set('users/client1/workouts/packed', { date: '2026-12-16T00:00:00.000Z', title: 'x', workout: packed.workout, workoutFormat: packed.format });

  const { log } = (await read('coach1', 'client1?days=28')).body;
  assert.deepStrictEqual(log.sessions.map(s => s.id), ['tomorrow', 'w1', 'packed', 'w0']);
  assert.strictEqual(log.sessions[2].exercises[0].sets[0].weight, 200);
  assert.strictEqual(log.truncated, false);
  assert.strictEqual((await read('coach1', 'client1?days=180')).body.log.sessions.at(-1).id, 'old');
});

test('planned sessions count ticked sets only; other logs count every set', () => {
  const log = [entry('Bench Press', [[60, 5], [100, 8, 1], [100, 7], [100, 6]], {
    completedArray: [true, true, true, false], setTypeArray: ['warmup', 'top-set', 'standard', 'standard'],
  })];
  const planned = sanitizeSession('a', '2026-12-21', '', { log, metadata: { source: 'program', planned: true, programDay: 'Upper A', programId: 'p1' } });
  assert.strictEqual(planned.day, 'Upper A');
  assert.strictEqual(planned.exercises[0].laidOut, 3);
  assert.deepStrictEqual(planned.exercises[0].sets, [{ weight: 100, reps: 8, rir: 1, type: 'top-set' }, { weight: 100, reps: 7, rir: null }]);
  assert.strictEqual(sanitizeSession('a', '2026-12-21', '', { log }).exercises[0].sets.length, 3);
  // Opened but never started.
  const untouched = [entry('Bench Press', [[100, 8]])];
  assert.strictEqual(sanitizeSession('a', '2026-12-21', '', { log: untouched, metadata: { planned: true } }), null);
  // Skipped sets are not lifted sets.
  assert.strictEqual(sanitizeSession('a', '2026-12-21', '', { log: [entry('Row', [[50, 8]], { skippedArray: [true] })] }), null);
});

test('joins quick-log rows of one lift, but not across gyms or machines', () => {
  const s = sanitizeSession('a', '2026-12-21', '', { log: [
    entry('Lat Pulldown', [[60, 10]]), entry('lat pulldown', [[65, 8]]),
    entry('Lat Pulldown', [[70, 8]], { sessionCtx: { altGym: true, gymName: ' City  Gym ' } }),
    entry('Lat Pulldown', [[75, 8]], { sessionCtx: { altMachine: true, machineId: 'm1', machineName: 'Red one' } }),
    entry('Lat Pulldown', [[80, 8]], { sessionCtx: { altMachine: true } }),
  ] });
  assert.deepStrictEqual(s.exercises.map(e => [e.placeKey, e.sets.length]), [['', 2], ['city gym', 1], ['|m:m1', 1], [null, 1]]);
});

test('effort is what was logged, never the target; ratings are bounded', () => {
  const s = sanitizeSession('a', '2026-12-21', '', {
    log: [entry('Row', [[50, 8]], { rpeArray: [8], targetRIR: 3 }), entry('Curl', [[10, 8]], { targetRIR: 3 })],
    sessionRating: { progressive: 4, fatigue: 9 }, efficiency: { durationMin: 61 },
  });
  assert.strictEqual(s.exercises[0].sets[0].rir, 2);
  assert.strictEqual(s.exercises[1].sets[0].rir, null);
  assert.deepStrictEqual(s.rating, { progressive: 4 });
  assert.strictEqual(s.durationMin, 61);
});

test('notes and unknown fields never leave the server; older shapes still read', () => {
  const s = sanitizeSession('a', '2026-12-21', '', { notes: 'SECRET', log: [entry('Row', [[50, 8]], { notes: 'SECRET', extra: 'SECRET' })], anything: 'SECRET' });
  assert.ok(!JSON.stringify(s).includes('SECRET'));
  const flat = sanitizeSession('a', '2026-12-21', 'Pull', { sets: [{ exercise: 'Row', weight: 50, reps: 8 }, { exercise: 'Row', weight: 50, reps: 7 }] });
  assert.strictEqual(flat.exercises[0].sets.length, 2);
  const nested = sanitizeSession('a', '2026-12-21', '', { exercises: [{ name: 'Row', unit: 'lb', sets: [{ weight: 100, reps: 8 }] }] });
  assert.strictEqual(nested.exercises[0].unit, 'lb');
  assert.strictEqual(sanitizeSession('a', '2026-12-21', '', null), null);
});

test('the switch is opt-in and stays undecided until answered', () => {
  assert.strictEqual(workoutLogsAllowed(null), false);
  assert.strictEqual(decidedSharing({ workouts: true }).workoutLogs, false);
  assert.deepStrictEqual(mergeSharing({ workouts: true }, { nutrition: true }), { workouts: true, nutrition: true });
  assert.strictEqual(workoutLogsAllowed(mergeSharing({}, { workoutLogs: true })), true);
});

test('exercise notes and skip reasons need their own switch; swaps come with the workout', async () => {
  link();
  save('w1', '2026-12-21', { title: 'Push A', metadata: { planned: true }, notes: 'SECRET', log: [
    entry('Machine Press', [[60, 8]], { completedArray: [true], replacedFrom: 'Bench Press', coachNote: '  Felt better ', skipReason: 'pain' }),
    entry('Dips', [[0, 10]], { skipReason: 'pain', coachNote: 'Elbow' }),
    entry('Fly', [[10, 10]], { skipReason: '<b>x</b>' }),
  ] });
  share({ workoutLogs: true });
  let { log } = (await read('coach1', 'client1')).body;
  assert.strictEqual(log.notesShared, false);
  assert.strictEqual(log.sessions[0].exercises[0].swappedFrom, 'Bench Press');
  assert.ok(!/Felt|Elbow|pain|SECRET/.test(JSON.stringify(log)));

  share({ workoutLogs: true, workoutNotes: true });
  ({ log } = (await read('coach1', 'client1')).body);
  const [press, dips, fly] = log.sessions[0].exercises;
  assert.strictEqual(log.notesShared, true);
  assert.strictEqual(press.note, 'Felt better');
  assert.strictEqual(press.skipReason, undefined); // it was done after all
  assert.deepStrictEqual([dips.note, dips.skipReason, dips.sets.length], ['Elbow', 'pain', 0]);
  assert.strictEqual(fly.skipReason, undefined);
  assert.ok(!JSON.stringify(log).includes('SECRET'));

  share({ workouts: false, workoutLogs: true, workoutNotes: true });
  assert.strictEqual((await read('coach1', 'client1')).status, 403);
});
