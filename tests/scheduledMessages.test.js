// src/scheduledMessages.js: coach messages scheduled for later (FEAT-6).
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const sm = require('../src/scheduledMessages');
const { createCoachNoteSender } = require('../src/coachNoteSend');

// In-memory stand-in for the bits of Firestore the module uses.
function fakeDb() {
  const docs = new Map();
  let auto = 0;
  let lock = Promise.resolve();
  const clone = v => JSON.parse(JSON.stringify(v));
  const snap = (path, data) => ({
    id: path.split('/').pop(), exists: data !== undefined,
    get: f => (data == null ? undefined : data[f]),
    data: () => (data === undefined ? undefined : clone(data)),
  });
  const docRef = path => ({ id: path.split('/').pop(), path, get: async () => snap(path, docs.get(path)), set: async (data, opts) => write(path, data, opts) });
  const write = (path, data, opts) => docs.set(path, opts && opts.merge ? { ...(docs.get(path) || {}), ...clone(data) } : clone(data));
  const OPS = { '==': (a, b) => a === b, '<=': (a, b) => a <= b, '<': (a, b) => a < b, '>=': (a, b) => a >= b };
  const query = (path, filters = [], max = Infinity) => ({
    where: (f, op, v) => query(path, [...filters, [f, op, v]], max),
    limit: n => query(path, filters, n),
    get: async () => {
      const out = [];
      for (const [k, v] of docs) {
        if (!k.startsWith(`${path}/`) || k.slice(path.length + 1).includes('/')) continue;
        if (filters.every(([f, op, val]) => OPS[op](v[f], val))) out.push(snap(k, v));
      }
      const list = out.slice(0, max);
      return { docs: list, size: list.length };
    },
  });
  const coll = path => ({ ...query(path), doc: id => docRef(`${path}/${id || `auto${String(++auto).padStart(6, '0')}`}`) });
  return {
    docs,
    collection: coll,
    batch: () => {
      const ops = [];
      return { set: (ref, data, opts) => ops.push([ref.path, data, opts]), commit: async () => ops.forEach(([p, d, o]) => write(p, d, o)) };
    },
    // Transactions run one at a time, as Firestore's retries make them behave.
    runTransaction: fn => {
      const run = lock.then(() => fn({ get: ref => ref.get(), set: (ref, data, opts) => write(ref.path, data, opts) }));
      lock = run.catch(() => {});
      return run;
    },
  };
}

function setup({ start = '2026-03-02T10:00:00.000Z', sendNote } = {}) {
  const db = fakeDb();
  let nowMs = Date.parse(start);
  const sent = [];
  const svc = sm.createScheduledMessages({
    db,
    now: () => new Date(nowMs),
    log: { error() {} },
    sendNote: sendNote || (async args => { sent.push(args); return { noteId: `note${sent.length}` }; }),
  });
  return { db, svc, sent, advance: ms => { nowMs += ms; }, setNow: iso => { nowMs = Date.parse(iso); } };
}

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

test('validateCreate checks text, time, tz and anchor', () => {
  const now = new Date('2026-03-02T10:00:00Z');
  const ok = { text: ' Hi ', sendAt: '2026-03-03T07:00:00Z', tz: 'Europe/Amsterdam', anchor: 'session', repeatWeekly: true };
  assert.deepStrictEqual(sm.validateCreate(ok, now).value,
    { text: 'Hi', sendAt: '2026-03-03T07:00:00.000Z', tz: 'Europe/Amsterdam', anchor: 'session', repeatWeekly: true });
  assert.strictEqual(sm.validateCreate({ ...ok, text: '   ' }, now).error.code, 'scheduled.empty');
  assert.strictEqual(sm.validateCreate({ ...ok, text: 'x'.repeat(2001) }, now).error.code, 'scheduled.too_long');
  assert.ok(sm.validateCreate({ ...ok, text: 'x'.repeat(2000) }, now).value);
  assert.strictEqual(sm.validateCreate({ ...ok, sendAt: 'soon' }, now).error.code, 'scheduled.invalid_time');
  assert.strictEqual(sm.validateCreate({ ...ok, sendAt: '2026-03-02T09:59:00Z' }, now).error.code, 'scheduled.in_past');
  assert.strictEqual(sm.validateCreate({ ...ok, sendAt: '2026-05-02T10:00:01Z' }, now).error.code, 'scheduled.too_far');
  assert.ok(sm.validateCreate({ ...ok, sendAt: '2026-05-01T10:00:00Z' }, now).value);
  assert.strictEqual(sm.validateCreate({ ...ok, tz: 'Mars/Olympus' }, now).error.code, 'scheduled.invalid_tz');
  assert.strictEqual(sm.validateCreate({ ...ok, anchor: 'lunch' }, now).error.code, 'scheduled.invalid_anchor');
  const defaults = sm.validateCreate({ text: 'a', sendAt: '2026-03-03T07:00:00Z' }, now).value;
  assert.deepStrictEqual([defaults.tz, defaults.anchor, defaults.repeatWeekly], ['UTC', 'custom', false]);
});

test('validateUpdate only takes the fields it is given', () => {
  const now = new Date('2026-03-02T10:00:00Z');
  assert.deepStrictEqual(sm.validateUpdate({ text: 'New' }, now).value, { text: 'New' });
  assert.deepStrictEqual(sm.validateUpdate({ repeatWeekly: false }, now).value, { repeatWeekly: false });
  assert.strictEqual(sm.validateUpdate({}, now).error.code, 'scheduled.nothing_to_change');
  assert.strictEqual(sm.validateUpdate({ sendAt: '2026-03-01T00:00:00Z' }, now).error.code, 'scheduled.in_past');
  assert.strictEqual(sm.validateUpdate({ text: '' }, now).error.code, 'scheduled.empty');
});

test('nextWeekSameLocal keeps the local time across DST changes', () => {
  // Amsterdam springs forward on 29 March 2026: 07:00 CET (06:00Z) → 07:00 CEST (05:00Z).
  assert.strictEqual(sm.nextWeekSameLocal('2026-03-26T06:00:00.000Z', 'Europe/Amsterdam'), '2026-04-02T05:00:00.000Z');
  // …and falls back on 25 October 2026.
  assert.strictEqual(sm.nextWeekSameLocal('2026-10-22T05:00:00.000Z', 'Europe/Amsterdam'), '2026-10-29T06:00:00.000Z');
  // New York: 8 March 2026.
  assert.strictEqual(sm.nextWeekSameLocal('2026-03-05T12:00:00.000Z', 'America/New_York'), '2026-03-12T11:00:00.000Z');
  // No change: exactly 7 days.
  assert.strictEqual(sm.nextWeekSameLocal('2026-06-04T05:00:00.000Z', 'Europe/Amsterdam'), '2026-06-11T05:00:00.000Z');
  // Unknown zone falls back to UTC.
  assert.strictEqual(sm.nextWeekSameLocal('2026-03-26T06:00:00.000Z', 'Nope/Nope'), '2026-04-02T06:00:00.000Z');
  // A local time inside the skipped hour lands just after it.
  const gap = sm.zonedToUtc({ year: 2026, month: 3, day: 29, hour: 2, minute: 30 }, 'Europe/Amsterdam');
  assert.strictEqual(sm.localParts(gap, 'Europe/Amsterdam').hour, 3);
});

test('create caps scheduled messages per coach', async () => {
  const { svc } = setup();
  const body = { text: 'Hi', sendAt: '2026-03-03T07:00:00Z', tz: 'UTC' };
  for (let i = 0; i < sm.MAX_SCHEDULED_PER_COACH; i += 1) {
    assert.ok((await svc.create({ coachUid: 'c1', clientUid: `u${i % 3}`, body })).value);
  }
  assert.strictEqual((await svc.create({ coachUid: 'c1', clientUid: 'u1', body })).error.status, 429);
  // Another coach has their own allowance.
  assert.ok((await svc.create({ coachUid: 'c2', clientUid: 'u1', body })).value);
});

test('the sender sends due messages once, and not the ones still to come', async () => {
  const { svc, sent, advance, db } = setup();
  const a = (await svc.create({ coachUid: 'c1', coachUsername: 'coachy', clientUid: 'u1', body: { text: 'Due soon', sendAt: '2026-03-02T11:00:00Z' } })).value;
  const b = (await svc.create({ coachUid: 'c1', coachUsername: 'coachy', clientUid: 'u1', body: { text: 'Later', sendAt: '2026-03-04T11:00:00Z' } })).value;

  assert.deepStrictEqual(await svc.runDue(), { sent: 0, skipped: 0, failed: 0, stuck: 0 });
  advance(HOUR);
  assert.strictEqual((await svc.runDue()).sent, 1);
  assert.deepStrictEqual(sent, [{ coachUid: 'c1', clientUid: 'u1', coachUsername: 'coachy', text: 'Due soon' }]);
  const doc = db.docs.get(`scheduledMessages/${a.id}`);
  assert.strictEqual(doc.status, 'sent');
  assert.strictEqual(doc.noteId, 'note1');
  assert.strictEqual(doc.sentAt, '2026-03-02T11:00:00.000Z');

  // Running again (or delivering the same id again) never sends twice.
  assert.strictEqual((await svc.runDue()).sent, 0);
  assert.strictEqual(await svc.deliver(a.id), 'skipped');
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(db.docs.get(`scheduledMessages/${b.id}`).status, 'scheduled');
});

test('overlapping runs claim each message once', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const sent = [];
  const { svc, advance } = setup({ sendNote: async args => { sent.push(args); await gate; return { noteId: 'n' }; } });
  await svc.create({ coachUid: 'c1', clientUid: 'u1', body: { text: 'Once', sendAt: '2026-03-02T10:30:00Z' } });
  advance(HOUR);
  const first = svc.runDue();
  const second = svc.runDue();
  release();
  const [r1, r2] = await Promise.all([first, second]);
  assert.strictEqual(r1.sent + r2.sent, 1);
  assert.strictEqual(sent.length, 1);
});

test('a failed send is not retried, and a stuck send is given up', async () => {
  const { svc, advance, db } = setup({ sendNote: async () => { throw new Error('not linked'); } });
  const m = (await svc.create({ coachUid: 'c1', clientUid: 'u1', body: { text: 'x', sendAt: '2026-03-02T10:30:00Z' } })).value;
  advance(HOUR);
  assert.strictEqual((await svc.runDue()).failed, 1);
  assert.strictEqual(db.docs.get(`scheduledMessages/${m.id}`).status, 'failed');
  assert.strictEqual((await svc.runDue()).failed, 0);

  db.docs.set('scheduledMessages/stuck1', { id: 'stuck1', coachId: 'c1', status: 'sending', claimedAt: new Date(Date.parse('2026-03-02T11:00:00Z') - 11 * 60 * 1000).toISOString() });
  db.docs.set('scheduledMessages/fresh1', { id: 'fresh1', coachId: 'c1', status: 'sending', claimedAt: '2026-03-02T10:59:00.000Z' });
  assert.strictEqual((await svc.runDue()).stuck, 1);
  assert.strictEqual(db.docs.get('scheduledMessages/stuck1').status, 'failed');
  assert.strictEqual(db.docs.get('scheduledMessages/fresh1').status, 'sending');
});

test('repeatWeekly queues next week at the same local time across DST, once', async () => {
  const { svc, setNow, db, sent } = setup({ start: '2026-03-20T10:00:00Z' });
  const m = (await svc.create({
    coachUid: 'c1', clientUid: 'u1',
    body: { text: 'Weekly', sendAt: '2026-03-26T06:00:00Z', tz: 'Europe/Amsterdam', anchor: 'session', repeatWeekly: true },
  })).value;
  setNow('2026-03-26T06:00:30Z');
  await svc.runDue();
  const next = db.docs.get(`scheduledMessages/${m.id}-w`);
  assert.strictEqual(next.status, 'scheduled');
  assert.strictEqual(next.sendAt, '2026-04-02T05:00:00.000Z'); // still 07:00 in Amsterdam
  assert.strictEqual(next.seriesId, m.id);
  assert.strictEqual(next.anchor, 'session');

  // The copy goes out next week and queues the one after.
  setNow('2026-04-02T05:00:10Z');
  await svc.runDue();
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(db.docs.get(`scheduledMessages/${m.id}-w-w`).sendAt, '2026-04-09T05:00:00.000Z');

  // Turning repeat off stops the series.
  await svc.update({ coachUid: 'c1', id: `${m.id}-w-w`, body: { repeatWeekly: false } });
  setNow('2026-04-09T05:01:00Z');
  await svc.runDue();
  assert.ok(!db.docs.has(`scheduledMessages/${m.id}-w-w-w`));
});

test('edit, send now and cancel are for the owning coach only', async () => {
  const { svc, sent, db } = setup();
  const m = (await svc.create({ coachUid: 'c1', clientUid: 'u1', body: { text: 'Hi', sendAt: '2026-03-05T07:00:00Z' } })).value;

  assert.strictEqual((await svc.update({ coachUid: 'c2', id: m.id, body: { text: 'Hijack' } })).error.status, 404);
  assert.strictEqual((await svc.cancel({ coachUid: 'c2', id: m.id })).error.status, 404);
  assert.strictEqual((await svc.sendNow({ coachUid: 'c2', id: m.id })).error.status, 404);
  assert.strictEqual((await svc.update({ coachUid: 'c1', id: 'missing', body: { text: 'x' } })).error.status, 404);

  const edited = await svc.update({ coachUid: 'c1', id: m.id, body: { text: 'Hello', sendAt: '2026-03-06T07:00:00Z' } });
  assert.deepStrictEqual([edited.value.text, edited.value.sendAt], ['Hello', '2026-03-06T07:00:00.000Z']);
  assert.deepStrictEqual((await svc.listForClient({ coachUid: 'c1', clientUid: 'u1' })).map(x => x.text), ['Hello']);
  assert.deepStrictEqual(await svc.listForClient({ coachUid: 'c2', clientUid: 'u1' }), []);

  const now = await svc.sendNow({ coachUid: 'c1', id: m.id });
  assert.strictEqual(now.value.status, 'sent');
  assert.strictEqual(sent.length, 1);
  assert.strictEqual((await svc.sendNow({ coachUid: 'c1', id: m.id })).error.status, 409);
  assert.strictEqual((await svc.cancel({ coachUid: 'c1', id: m.id })).error.status, 409);
  assert.strictEqual((await svc.update({ coachUid: 'c1', id: m.id, body: { text: 'late' } })).error.status, 409);

  const c = (await svc.create({ coachUid: 'c1', clientUid: 'u1', body: { text: 'Bye', sendAt: '2026-03-05T07:00:00Z' } })).value;
  assert.strictEqual((await svc.cancel({ coachUid: 'c1', id: c.id })).value.status, 'cancelled');
  assert.strictEqual(db.docs.get(`scheduledMessages/${c.id}`).status, 'cancelled');
  assert.deepStrictEqual(await svc.listForClient({ coachUid: 'c1', clientUid: 'u1' }), []);
});

test('routes: roster ownership, validation and the full lifecycle', async () => {
  const { db, svc, sent } = setup();
  db.docs.set('coaches/c1/clients/u1', { status: 'active' });
  db.docs.set('coaches/c1/clients/u2', { status: 'ended' });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { username: req.get('x-user'), uid: req.get('x-user') }; next(); });
  app.use('/api/coach', sm.createRouter({
    db, service: svc,
    resolveCallerUid: async u => u.uid,
    clientTimeZone: async uid => (uid === 'u1' ? 'Europe/Amsterdam' : null),
    sendError: (res, s, code, message) => res.status(s).json({ success: false, error: { code, message } }),
    sendSuccess: (res, s, d = {}) => res.status(s).json({ success: true, ...d }),
  }));
  const srv = app.listen(0);
  const call = async (method, url, body, user = 'c1') => {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, {
      method, headers: { 'content-type': 'application/json', 'x-user': user }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };
  try {
    const body = { text: 'See you Thursday', sendAt: '2026-03-05T06:00:00Z', tz: 'Europe/Amsterdam', anchor: 'session' };
    assert.strictEqual((await call('POST', '/api/coach/clients/u2/messages/scheduled', body)).status, 404);
    assert.strictEqual((await call('POST', '/api/coach/clients/u1/messages/scheduled', body, 'c2')).status, 404);
    assert.strictEqual((await call('POST', '/api/coach/clients/u1/messages/scheduled', { ...body, text: '' })).status, 422);

    let r = await call('POST', '/api/coach/clients/u1/messages/scheduled', body);
    assert.strictEqual(r.status, 201);
    const id = r.body.message.id;
    assert.strictEqual(r.body.message.status, 'scheduled');

    r = await call('GET', '/api/coach/clients/u1/messages/scheduled');
    assert.strictEqual(r.body.clientTz, 'Europe/Amsterdam');
    assert.deepStrictEqual(r.body.messages.map(m => m.id), [id]);

    assert.strictEqual((await call('PATCH', `/api/coach/messages/scheduled/${id}`, { text: 'x' }, 'c2')).status, 404);
    r = await call('PATCH', `/api/coach/messages/scheduled/${id}`, { text: 'See you Friday', repeatWeekly: true });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.message.repeatWeekly, true);

    assert.strictEqual((await call('POST', `/api/coach/messages/scheduled/${id}/send-now`, null, 'c2')).status, 404);
    r = await call('POST', `/api/coach/messages/scheduled/${id}/send-now`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(sent[0].text, 'See you Friday');
    // Sending a weekly message early keeps the series going.
    assert.strictEqual(db.docs.get(`scheduledMessages/${id}-w`).sendAt, '2026-03-12T06:00:00.000Z');

    assert.strictEqual((await call('DELETE', `/api/coach/messages/scheduled/${id}-w`, null, 'c2')).status, 404);
    r = await call('DELETE', `/api/coach/messages/scheduled/${id}-w`);
    assert.strictEqual(r.body.message.status, 'cancelled');
  } finally {
    srv.close();
  }
});

// The real note sender (src/coachNoteSend.js), with its side effects recorded.
function noteSender(db) {
  const log = { recorded: [], notified: [], touched: [] };
  const send = createCoachNoteSender({
    db,
    serverTimestamp: () => 'ts',
    recordCoachNote: async args => { log.recorded.push(args.clientUid); },
    notifyCoachNote: async args => { log.notified.push(args.clientUsername); },
    usernameForUid: async uid => (uid === 'u1' ? 'sam' : ''),
    touch: async (coachUid, ids) => { log.touched.push(...ids); },
  });
  return { send, log };
}

test('a scheduled message to a client without an account is delivered without a push', async () => {
  const db = fakeDb();
  db.docs.set('coaches/c1/clients/m1', { status: 'managed', athleteDisplayName: 'Jo from the gym', connectCode: 'ABCD2345' });
  db.docs.set('coaches/c1/clients/u1', { status: 'active', athleteDisplayName: 'sam' });
  const { send, log } = noteSender(db);
  let nowMs = Date.parse('2026-03-02T10:00:00Z');
  const svc = sm.createScheduledMessages({ db, now: () => new Date(nowMs), log: { error() {} }, sendNote: send });

  const managed = (await svc.create({ coachUid: 'c1', coachUsername: 'coachy', clientUid: 'm1', body: { text: 'Welcome Jo', sendAt: '2026-03-02T10:30:00Z' } })).value;
  const active = (await svc.create({ coachUid: 'c1', coachUsername: 'coachy', clientUid: 'u1', body: { text: 'Hi Sam', sendAt: '2026-03-02T10:30:00Z' } })).value;
  nowMs += 3600 * 1000;
  assert.deepStrictEqual(await svc.runDue(), { sent: 2, skipped: 0, failed: 0, stuck: 0 });

  // Both notes land in the thread and the client's inbox, as a normal Send would.
  for (const [m, uid, text] of [[managed, 'm1', 'Welcome Jo'], [active, 'u1', 'Hi Sam']]) {
    const doc = db.docs.get(`scheduledMessages/${m.id}`);
    assert.strictEqual(doc.status, 'sent');
    assert.deepStrictEqual(db.docs.get(`coaches/c1/clients/${uid}/notes/${doc.noteId}`), { text, from: 'coachy', coachUsername: 'coachy', createdAt: 'ts' });
    assert.ok(db.docs.has(`users/${uid}/coachNotes/${doc.noteId}`));
  }
  assert.deepStrictEqual(log.recorded.sort(), ['m1', 'u1']);
  assert.deepStrictEqual(log.touched.sort(), ['m1', 'u1']);
  // Only the client with an account is pushed; a managed client's name is free text, never a username.
  assert.deepStrictEqual(log.notified, ['sam']);
});

test('a weekly message to a client without an account keeps repeating without pushes', async () => {
  const db = fakeDb();
  db.docs.set('coaches/c1/clients/m1', { status: 'managed', athleteDisplayName: 'Jo' });
  const { send, log } = noteSender(db);
  let nowMs = Date.parse('2026-03-20T10:00:00Z');
  const svc = sm.createScheduledMessages({ db, now: () => new Date(nowMs), log: { error() {} }, sendNote: send });
  const m = (await svc.create({ coachUid: 'c1', clientUid: 'm1', body: { text: 'Weekly', sendAt: '2026-03-26T06:00:00Z', tz: 'Europe/Amsterdam', repeatWeekly: true } })).value;
  nowMs = Date.parse('2026-03-26T06:01:00Z');
  await svc.runDue();
  nowMs = Date.parse('2026-04-02T05:01:00Z');
  await svc.runDue();
  assert.strictEqual(db.docs.get(`scheduledMessages/${m.id}-w`).status, 'sent');
  assert.strictEqual(db.docs.get(`scheduledMessages/${m.id}-w-w`).status, 'scheduled');
  assert.strictEqual(log.recorded.length, 2);
  assert.deepStrictEqual(log.notified, []);
});

test('routes accept a client without an account, and still refuse ended links', async () => {
  const db = fakeDb();
  db.docs.set('coaches/c1/clients/m1', { status: 'managed', athleteDisplayName: 'Jo' });
  db.docs.set('coaches/c1/clients/e1', { status: 'ended' });
  const svc = sm.createScheduledMessages({ db, now: () => new Date('2026-03-02T10:00:00Z'), log: { error() {} }, sendNote: async () => ({ noteId: 'n' }) });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { username: 'c1', uid: req.get('x-user') }; next(); });
  app.use('/api/coach', sm.createRouter({
    db, service: svc, resolveCallerUid: async u => u.uid, clientTimeZone: async () => null,
    sendError: (res, s, code, message) => res.status(s).json({ success: false, error: { code, message } }),
    sendSuccess: (res, s, d = {}) => res.status(s).json({ success: true, ...d }),
  }));
  const srv = app.listen(0);
  const call = async (method, url, body, user = 'c1') => {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers: { 'content-type': 'application/json', 'x-user': user }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  try {
    const body = { text: 'Welcome', sendAt: '2026-03-03T07:00:00Z' };
    assert.strictEqual((await call('POST', '/api/coach/clients/m1/messages/scheduled', body)).status, 201);
    const list = await call('GET', '/api/coach/clients/m1/messages/scheduled');
    assert.strictEqual(list.body.messages.length, 1);
    assert.strictEqual(list.body.clientTz, null); // no account, so no device time zone yet
    assert.strictEqual((await call('POST', '/api/coach/clients/e1/messages/scheduled', body)).status, 404);
    assert.strictEqual((await call('POST', '/api/coach/clients/m1/messages/scheduled', body, 'c2')).status, 404);
  } finally {
    srv.close();
  }
});

test('sendCoachNote refuses a client that is not on the roster', async () => {
  const { send, log } = noteSender(fakeDb());
  await assert.rejects(send({ coachUid: 'c1', clientUid: 'nobody', coachUsername: 'coachy', text: 'x' }), e => e.code === 'coach.not_linked');
  assert.deepStrictEqual(log, { recorded: [], notified: [], touched: [] });
});
