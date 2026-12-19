// Cable ratio (src/cableRatio.js): sets on a 2:1 (double pulley) machine
// count half the stack number in volume. The entryFactor cases mirror the
// app's tests/machines.test.js "entryFactor" block (TrainingLog-mobile #623).
const test = require('node:test');
const assert = require('node:assert/strict');

const C = require('../src/cableRatio');
const { computeSessionVolume } = require('../workoutStore');
const S = require('../src/lifecycleStats');
const { runTool } = require('../src/coach/tools');

const mk = (id, extra = {}) => ({ id, exercise: 'chest press', brand: '', model: '', gym: '', settings: [], main: false, createdAt: 1, ...extra });
const all = [
  mk('main1', { main: true, ratio: '2:1' }),
  mk('dbl', { ratio: '2:1' }),
  mk('single', { ratio: '1:1' }),
];
const idx = C.factorIndex(all);
const entry = ctx => ({ exercise: 'Chest Press', ...(ctx ? { sessionCtx: ctx } : {}) });

test('entryFactor: untagged sets use the main machine ratio', () => {
  assert.equal(C.entryFactor(idx, entry(null)), 0.5);
});

test('entryFactor: a saved machine uses its own ratio', () => {
  assert.equal(C.entryFactor(idx, entry({ altMachine: true, machineId: 'dbl' })), 0.5);
  assert.equal(C.entryFactor(idx, entry({ altMachine: true, machineId: 'single' })), 1);
});

test('entryFactor: unsaved machine and main machine at another gym count in full', () => {
  assert.equal(C.entryFactor(idx, entry({ altMachine: true })), 1);
  assert.equal(C.entryFactor(idx, entry({ altGym: true, gymName: 'Hotel' })), 1);
});

test('entryFactor: a workout-level tag applies when the entry has none', () => {
  assert.equal(C.entryFactor(idx, entry(null), { _sessionCtx: { altMachine: true, machineId: 'single' } }), 1);
});

test('entryFactor: other exercises are untouched', () => {
  assert.equal(C.entryFactor(idx, { exercise: 'Squat' }), 1);
});

test('entryFactor: exercise names match normalised; no index means 1', () => {
  assert.equal(C.entryFactor(idx, { exercise: '  chest   PRESS ' }), 0.5);
  assert.equal(C.entryFactor(null, entry(null)), 1);
});

test('cleanRatio / ratioFactor accept only 1:1 and 2:1', () => {
  assert.equal(C.cleanRatio(' 2 : 1 '), '2:1');
  assert.equal(C.cleanRatio('3:1'), '');
  assert.equal(C.ratioFactor('2:1'), 0.5);
  assert.equal(C.ratioFactor('1:1'), 1);
  assert.equal(C.ratioFactor(undefined), 1);
});

test('machinesFromSyncDocs skips deleted and unreadable items', () => {
  const doc = v => ({ data: () => v });
  const list = C.machinesFromSyncDocs([
    doc({ store: 'machines', data: JSON.stringify(mk('a', { main: true, ratio: '2:1' })) }),
    doc({ store: 'machines', data: null, deleted: true }),
    doc({ store: 'machines', data: '{bad' }),
  ]);
  assert.deepEqual(list.map(m => m.id), ['a']);
  assert.ok(C.isEmptyIndex(C.factorIndex([mk('b', { ratio: '1:1', main: true })])));
});

test('loadFactorIndex reads the synced machines store; null without 2:1', async () => {
  const fakeDb = items => ({
    collection: path => ({
      where: (field, op, value) => ({
        get: async () => {
          assert.equal(path, 'users/u1/syncItems');
          assert.deepEqual([field, op, value], ['store', '==', 'machines']);
          return { docs: items.map(m => ({ data: () => ({ store: 'machines', data: JSON.stringify(m) }) })) };
        },
      }),
    }),
  });
  const got = await C.loadFactorIndex(fakeDb([mk('a', { main: true, ratio: '2:1' })]), 'u1');
  assert.equal(got.main['chest press'], 0.5);
  assert.equal(await C.loadFactorIndex(fakeDb([mk('a', { main: true, ratio: '1:1' })]), 'u1'), null);
  const broken = { collection: () => { throw new Error('offline'); } };
  const origError = console.error;
  console.error = () => {};
  try { assert.equal(await C.loadFactorIndex(broken, 'u1'), null); } finally { console.error = origError; }
});

test('computeSessionVolume counts half the stack on 2:1', () => {
  const w = { log: [
    { exercise: 'Chest Press', repsArray: [10], weightsArray: [40] },
    { exercise: 'Squat', repsArray: [5], weightsArray: [100] },
  ] };
  assert.equal(computeSessionVolume(w, idx), 200 + 500);
  assert.equal(computeSessionVolume(w), 400 + 500);
  const tagged = { log: [{ exercise: 'Chest Press', repsArray: [10], weightsArray: [40], sessionCtx: { altMachine: true, machineId: 'single' } }] };
  assert.equal(computeSessionVolume(tagged, idx), 400);
  const exShape = { exercises: [{ name: 'Chest Press', sets: [{ weight: 40, reps: 10 }] }] };
  assert.equal(computeSessionVolume(exShape, idx), 200);
});

test('lifecycle stats: weekly volume uses the factor', () => {
  const week = { start: '2026-11-30', end: '2026-12-06' };
  const workouts = S.normalizeWorkouts([
    { date: '2026-12-01', workout: { date: '2026-12-01', log: [
      { exercise: 'Chest Press', repsArray: [10], weightsArray: [40] },
      { exercise: 'Squat', repsArray: [5], weightsArray: [100] },
    ] } },
    { date: '2026-12-03', workout: { date: '2026-12-03', _sessionCtx: { altGym: true }, log: [
      { exercise: 'Chest Press', repsArray: [10], weightsArray: [40] },
    ] } },
  ]);
  assert.equal(S.buildWeeklyStats({ workouts, week }).volumeKg, 400 + 500 + 400);
  assert.equal(S.buildWeeklyStats({ workouts, week, factors: idx }).volumeKg, 200 + 500 + 400);
});

test('coach tools: tonnage and exercise volume use the pack loadFactor', () => {
  const pack = {
    generatedAt: '2026-12-07T09:00:00Z',
    workouts: [{ date: '2026-12-05', exercises: [
      { name: 'Chest Press', loadFactor: 0.5, sets: [{ w: 40, r: 10 }] },
      { name: 'Squat', sets: [{ w: 100, r: 5 }] },
    ] }],
  };
  const summary = runTool('get_training_summary', { weeks: 1 }, pack).result;
  assert.equal(summary.weeks[0].tonnageKg, 200 + 500);
  const hist = runTool('get_exercise_history', { exercise: 'chest press' }, pack).result;
  assert.equal(hist.sessions[0].volumeKg, 200);
  assert.equal(hist.sessions[0].topSet, '40×10'); // stack number, as typed
  assert.match(hist.sessions[0].cable, /2:1/);
});
