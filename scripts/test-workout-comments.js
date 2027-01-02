// Tests for the comments under a workout (src/workoutComments.js) against an
// in-memory stand-in for the parts of Firestore it uses. All users are made
// up. Run: node scripts/test-workout-comments.js
'use strict';

const path = require('path');
const express = require('express');
const wc = require(path.join(__dirname, '..', 'src', 'workoutComments'));

const results = [];
const check = (label, cond) => results.push({ label, pass: !!cond });

function fakeDb() {
  const docs = new Map();
  let auto = 0;
  const clone = v => JSON.parse(JSON.stringify(v));
  const docRef = p => ({
    id: p.split('/').pop(),
    get: async () => snap(p, docs.get(p)),
    set: async (data, opts) => { docs.set(p, opts && opts.merge ? { ...(docs.get(p) || {}), ...clone(data) } : clone(data)); },
    delete: async () => { docs.delete(p); },
  });
  const snap = (p, data) => ({ id: p.split('/').pop(), exists: data !== undefined, ref: docRef(p), data: () => (data === undefined ? undefined : clone(data)), get: f => (data == null ? undefined : data[f]) });
  const coll = (p, filters = []) => ({
    doc: id => docRef(`${p}/${id || `auto${String(++auto).padStart(4, '0')}`}`),
    where: (f, _op, v) => coll(p, [...filters, [f, v]]),
    get: async () => ({
      docs: [...docs.entries()].filter(([k]) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes('/'))
        .filter(([, d]) => filters.every(([f, v]) => d[f] === v)).map(([k, d]) => snap(k, d)),
    }),
  });
  return { docs, collection: coll };
}
const sendError = (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } });
const sendSuccess = (res, status, data = {}) => res.status(status).json({ success: true, ...data });

(async () => {
  const db = fakeDb();
  const notified = [];
  const users = {
    coach: { uid: 'c1', username: 'coach_a' }, second: { uid: 'c2', username: 'coach_b' }, pend: { uid: 'c3', username: 'coach_c' },
    ana: { uid: 'u1', username: 'client_a' }, bob: { uid: 'u2', username: 'client_b' },
  };
  db.docs.set('coaches/c1/clients/u1', { athleteDisplayName: 'client_a', status: 'active' });
  db.docs.set('coaches/c3/clients/u1', { athleteDisplayName: 'client_a', status: 'pending' });
  db.docs.set('users/u1/coachInvites/c1', { status: 'active', coachUsername: 'coach_a' });
  db.docs.set('users/u1/coachInvites/c3', { status: 'pending', coachUsername: 'coach_c' });
  let shared = true;
  let t = 0;
  const routers = wc.createRouters({
    db, sendError, sendSuccess,
    resolveCallerUid: async u => u?.uid || null,
    logsAllowed: async uid => uid === 'u1' && shared,
    notifyComment: async x => { notified.push({ kind: 'comment', ...x }); },
    notifyReply: async x => { notified.push({ kind: 'reply', ...x }); },
    now: () => new Date(Date.UTC(2026, 10, 3, 9, 0, t++)),
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = users[req.get('x-user')]; next(); });
  app.use('/api/client/workout-comments', routers.client);
  app.use('/api/coach/clients/:clientUid', routers.coach);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, user, body) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-user': user }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const roster = () => db.docs.get('coaches/c1/clients/u1');
  const mine = '/api/client/workout-comments';
  const theirs = '/api/coach/clients/u1/workout-comments';
  const w1 = { workoutId: 'w1', date: '2026-11-02T10:00:00.000Z', title: 'Push A' };

  try {
    let r = await call('POST', mine, 'ana', { ...w1, text: '  Shoulder felt off. ' });
    check('client comments; the one active coach gets it', r.status === 201 && r.body.comment.coachUid === 'c1' && r.body.comment.text === 'Shoulder felt off.' && r.body.comment.workoutDate === '2026-11-02');
    check('the workout waits on the coach', roster().awaitingWorkoutReplies.length === 1 && roster().awaitingWorkoutReplies[0].title === 'Push A');
    check('coach notified without the text', notified.length === 1 && notified[0].kind === 'reply' && notified[0].coachUsername === 'coach_a' && !('text' in notified[0]));
    await call('POST', mine, 'ana', { ...w1, text: 'Again' });
    await call('POST', mine, 'ana', { workoutId: 'w2', date: '2026-11-03', text: 'Good one' });
    check('one waiting row per workout, newest first', roster().awaitingWorkoutReplies.map(x => x.workoutId).join() === 'w2,w1');

    r = await call('GET', theirs, 'coach');
    check('coach reads every thread, oldest first', r.status === 200 && r.body.comments.length === 3 && r.body.comments[0].workoutId === 'w1' && r.body.awaiting.length === 2);
    r = await call('POST', theirs, 'coach', { ...w1, text: 'Swap to neutral grip.' });
    check('a coach reply clears that workout only', r.status === 201 && r.body.comment.author === 'coach' && roster().awaitingWorkoutReplies.map(x => x.workoutId).join() === 'w2');
    check('client notified', notified.at(-1).kind === 'comment' && notified.at(-1).clientUsername === 'client_a' && notified.at(-1).workoutId === 'w1');
    r = await call('POST', `${theirs}/done`, 'coach', { workoutId: 'w2' });
    check('done clears without a reply', r.status === 200 && r.body.awaiting.length === 0 && roster().awaitingWorkoutReplies.length === 0);

    r = await call('GET', mine, 'ana');
    check('client reads threads and may start new ones', r.body.comments.length === 4 && r.body.canStart === true && r.body.coaches.length === 1);

    shared = false;
    r = await call('POST', theirs, 'coach', { workoutId: 'w9', date: '2026-11-04', text: 'Hi' });
    check('no new thread without full workouts', r.status === 403 && r.body.error.code === 'coach.workout_log_not_shared');
    r = await call('POST', mine, 'ana', { workoutId: 'w9', date: '2026-11-04', text: 'Hi' });
    check('same for the client', r.status === 403);
    r = await call('POST', mine, 'ana', { ...w1, text: 'Thanks' });
    check('an open thread carries on', r.status === 201);
    shared = true;

    check('bad input is refused', (await call('POST', mine, 'ana', { ...w1, text: '  ' })).status === 422
      && (await call('POST', mine, 'ana', { date: '2026-11-02', text: 'x' })).status === 422
      && (await call('POST', theirs, 'coach', { workoutId: 'w1', date: '2026-02-30', text: 'x' })).status === 422);
    check('pending and unrelated coaches are kept out', (await call('GET', theirs, 'pend')).status === 404 && (await call('GET', theirs, 'second')).status === 404
      && (await call('POST', theirs, 'second', { ...w1, text: 'x' })).status === 404);
    check('no coach, no comment', (await call('POST', mine, 'bob', { ...w1, text: 'x' })).status === 409 && (await call('GET', mine, 'bob')).body.comments.length === 0);
    check('a client cannot write to a coach who is not theirs', (await call('POST', mine, 'ana', { ...w1, coachUid: 'c2', text: 'x' })).status === 422);

    db.docs.set('coaches/c2/clients/u1', { status: 'active' });
    db.docs.set('users/u1/coachInvites/c2', { status: 'active', coachUsername: 'coach_b' });
    check('with two coaches the client picks one', (await call('POST', mine, 'ana', { ...w1, text: 'x' })).status === 422
      && (await call('POST', mine, 'ana', { ...w1, coachUid: 'c2', text: 'For B' })).status === 201);
    check('one coach never sees the other thread', (await call('GET', theirs, 'second')).body.comments.map(c => c.text).join() === 'For B'
      && !(await call('GET', theirs, 'coach')).body.comments.some(c => c.text === 'For B'));

    check('unlink removes that pair only', await wc.deleteWorkoutComments(db, { coachUid: 'c2', clientUid: 'u1' }) === 1);
    check('nothing is deleted without an account', await wc.deleteWorkoutComments(db, {}) === 0);
    check('client deletion removes the rest', await wc.deleteWorkoutComments(db, { clientUid: 'u1' }) === 5 && ![...db.docs.keys()].some(k => k.startsWith('workoutComments/')));
  } finally { server.close(); }

  for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.label}`);
  const failed = results.filter(r => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
