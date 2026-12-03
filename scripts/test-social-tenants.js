// Tenant scoping for branded coaching (src/socialTenant.js,
// docs/coach-branding.md): feed, friends, groups and the exercise board.
// A branded client (tenant coachA) only meets people in the same tenant;
// untagged users keep the public behaviour; with the flag off nothing is
// scoped even when tenant tags are stored.
//
// Run: node scripts/test-social-tenants.js
const express = require('express');
const { createGroupsRouter } = require('../src/routes/groups');
const { createFeedRouter } = require('../src/routes/feed');
const { createFriendsRouter } = require('../src/routes/friends');
const { createExerciseBoardRouter, recordExerciseBests } = require('../src/routes/exerciseBoard');
const { createSocialTenants } = require('../src/socialTenant');
const { createBrandingFlag } = require('../src/brandingFlag');

// ── Fake Firestore (same stand-in as test-social.js) ─────────────────────────
const SENTINEL_TS = { __ts: true };
const FieldValue = {
  serverTimestamp: () => SENTINEL_TS,
  arrayUnion: (...v) => ({ __union: v }),
};
const store = new Map(); // "coll/id" -> data
let autoId = 0;
let clockMs = Date.parse('2026-12-02T08:00:00Z');
function resolve(data, prev = {}) {
  const out = { ...prev };
  for (const [k, v] of Object.entries(data)) {
    let val = v === SENTINEL_TS ? new Date(clockMs += 1000) : v;
    if (val && val.__union) val = [...new Set([...(prev[k] || []), ...val.__union])];
    if (k.includes('.')) { const [a, b] = k.split('.'); out[a] = { ...(out[a] || {}), [b]: val }; }
    else out[k] = val;
  }
  return out;
}
function snapOf(coll, id) {
  const data = store.get(`${coll}/${id}`);
  return { id, exists: !!data, ref: docRef(coll, id), data: () => data && { ...data }, get: f => data && data[f] };
}
function docRef(coll, id) {
  return {
    id,
    get: async () => snapOf(coll, id),
    set: async (d, o) => { store.set(`${coll}/${id}`, resolve(d, o?.merge ? store.get(`${coll}/${id}`) : {})); },
    update: async d => { if (!store.has(`${coll}/${id}`)) throw new Error('no doc'); store.set(`${coll}/${id}`, resolve(d, store.get(`${coll}/${id}`))); },
    delete: async () => { store.delete(`${coll}/${id}`); },
  };
}
function query(coll, filters = [], order = null, lim = Infinity, after = null) {
  const q = {
    where: (f, op, v) => query(coll, [...filters, [f, op, v]], order, lim, after),
    orderBy: (f, dir) => query(coll, filters, [f, dir], lim, after),
    limit: n => query(coll, filters, order, n, after),
    startAfter: v => query(coll, filters, order, lim, v),
    get: async () => {
      let docs = [...store.keys()].filter(k => k.startsWith(coll + '/') && !k.slice(coll.length + 1).includes('/'))
        .map(k => snapOf(coll, k.slice(coll.length + 1)));
      docs = docs.filter(d => filters.every(([f, op, v]) => {
        const x = d.get(f);
        if (op === '==') return x === v;
        if (op === 'array-contains') return (x || []).includes(v);
        if (op === 'in') return v.includes(x);
        if (op === '>=') return x >= v;
        if (op === '<') return x < v;
        return false;
      }));
      if (order) {
        const [f, dir] = order; const s = dir === 'desc' ? -1 : 1;
        const val = x => (x instanceof Date ? x.getTime() : typeof x === 'number' ? x : new Date(x).getTime());
        docs = docs.filter(d => d.get(f) != null).sort((a, b) => (val(a.get(f)) - val(b.get(f))) * s);
        if (after) docs = docs.filter(d => (val(d.get(f)) - val(after)) * s > 0);
      }
      docs = docs.slice(0, lim);
      return { docs, size: docs.length };
    },
    add: async d => { const id = `g${++autoId}`; await docRef(coll, id).set(d); return docRef(coll, id); },
    doc: id => docRef(coll, id),
  };
  return q;
}
const db = {
  collection: name => query(name),
  getAll: (...refs) => Promise.all(refs.map(r => r.get())),
  batch: () => { const ops = []; return { set: (r, d, o) => ops.push(() => r.set(d, o)), update: (r, d) => ops.push(() => r.update(d)), delete: r => ops.push(() => r.delete()), commit: async () => { for (const op of ops) await op(); } }; },
  runTransaction: async fn => {
    const writes = [];
    const result = await fn({ get: r => r.get(), update: (r, d) => writes.push(() => r.update(d)), set: (r, d, o) => writes.push(() => r.set(d, o)), delete: r => writes.push(() => r.delete()) });
    for (const w of writes) await w();
    return result;
  },
};

// amy and ben are clients of branded coach A; cat and dan are ordinary users.
// amy↔cat were friends before amy's coach turned branding on.
for (const [name, uid] of [['amy', 'uAmy'], ['ben', 'uBen'], ['cat', 'uCat'], ['dan', 'uDan']]) {
  store.set(`usernames/${name}`, { uid });
  store.set(`users/${uid}`, { username: name });
}
const pair = (a, b, status = 'accepted') => store.set(`friendships/${[a, b].sort().join('__')}`, {
  users: [a, b].sort(), names: { [a]: a, [b]: b }, status, requester: a, recipient: b,
});
pair('amy', 'ben');
pair('amy', 'cat');
pair('cat', 'dan');

const sendError = (res, s, code, message) => res.status(s).json({ success: false, error: { code, message } });
const sendSuccess = (res, s, d = {}) => res.status(s).json({ success: true, ...d });

function appWith(flagValue) {
  const tenants = createSocialTenants({ db, flag: createBrandingFlag(flagValue) });
  const common = { db, FieldValue, firebaseEnabled: true, sendError, sendSuccess, tenants };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { username: req.headers['x-user'] }; next(); });
  app.use('/api/feed', createFeedRouter(common));
  app.use('/api/friends', createFriendsRouter(common));
  app.use('/api/groups', createGroupsRouter(common));
  app.use('/api/leaderboard/exercises', createExerciseBoardRouter(common));
  return { app, tenants };
}

let failures = 0;
const check = (label, cond, extra) => {
  if (!cond) failures++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}${!cond && extra ? ' → ' + JSON.stringify(extra) : ''}`);
};

function listen(app) {
  return new Promise(done => {
    const server = app.listen(0, () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const call = async (user, method, p, body) => {
        const r = await fetch(base + p, { method, headers: { 'x-user': user, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
      };
      done({ server, call });
    });
  });
}

const workout = kg => ({ log: [{ name: 'Squat', repsArray: [1], weightsArray: [kg] }] });

(async () => {
  // ── Flag on, coach A allow-listed ───────────────────────────────────────────
  const on = appWith('coachA');
  for (const [name, kg] of [['amy', 100], ['ben', 120], ['cat', 140], ['dan', 160]]) {
    await recordExerciseBests(db, { username: name, workoutId: `w-${name}`, date: '2026-12-01', workout: workout(kg) });
  }
  await on.tenants.set({ uid: 'uAmy', username: 'amy', tenant: 'coachA' });
  await on.tenants.set({ uid: 'uBen', username: 'ben', tenant: 'coachA' });
  check('tag reaches the user and exercise board docs',
    store.get('exerciseBests/squat__amy').tenant === 'coachA' && store.get('users/uAmy').tenant === 'coachA');

  let { server, call } = await listen(on.app);
  try {
    console.log('— feed');
    for (const u of ['amy', 'ben', 'cat', 'dan']) await call(u, 'POST', '/api/feed', { type: 'update', text: `hello from ${u}` });
    let r = await call('amy', 'GET', '/api/feed');
    let authors = new Set(r.body.posts.map(p => p.author));
    check('branded amy sees ben, not her old friend cat', authors.has('ben') && !authors.has('cat'), r.body);
    r = await call('cat', 'GET', '/api/feed');
    authors = new Set(r.body.posts.map(p => p.author));
    check('unbranded cat sees dan, not branded amy', authors.has('dan') && !authors.has('amy'), [...authors]);

    console.log('— friends');
    r = await call('amy', 'GET', '/api/friends');
    check('amy’s list only shows ben', r.body.friends.map(f => f.username).join() === 'ben', r.body);
    r = await call('amy', 'POST', '/api/friends/requests', { username: 'dan' });
    check('branded amy cannot find dan (404)', r.status === 404 && r.body.error.code === 'friends.not_found', r);
    r = await call('dan', 'POST', '/api/friends/requests', { username: 'ben' });
    check('dan cannot find branded ben (404)', r.status === 404, r);
    r = await call('cat', 'POST', '/api/friends/requests', { username: 'dan' });
    check('two unbranded users behave as before (already friends)', r.status === 409, r);

    console.log('— exercise board');
    r = await call('amy', 'GET', '/api/leaderboard/exercises?lift=squat&range=all');
    check('amy’s board is her coach’s community only', r.body.items.map(i => i.username).join() === 'ben,amy', r.body.items);
    r = await call('cat', 'GET', '/api/leaderboard/exercises?lift=squat&range=all');
    check('public board still lists everyone', r.body.items.length === 4, r.body.items);
    await recordExerciseBests(db, { username: 'amy', workoutId: 'w-amy-2', date: '2026-12-02', workout: workout(150) });
    check('a new best keeps the tenant tag', store.get('exerciseBests/squat__amy').tenant === 'coachA');
    // 150 passes ben (120, same tenant) and cat (140, public board).
    const told = [...store.values()].filter(v => v.type === 'exercise_passed' && v.actor === 'amy').map(v => v.to);
    check('amy passing ben and cat only notifies ben', told.join() === 'ben', told);

    console.log('— groups');
    r = await call('amy', 'POST', '/api/groups', { name: 'Team A' });
    check('amy creates a group', r.status === 201, r);
    const teamA = r.body.group.id;
    check('group carries the tenant', store.get(`groups/${teamA}`).tenant === 'coachA');
    r = await call('cat', 'POST', '/api/groups', { name: 'Open Lifters' });
    const open = r.body.group.id;
    check('cat’s group has no tenant', !('tenant' in store.get(`groups/${open}`)));
    r = await call('dan', 'GET', '/api/groups');
    let names = r.body.groups.map(g => g.name);
    check('dan discovers Open Lifters, not Team A', names.includes('Open Lifters') && !names.includes('Team A'), names);
    r = await call('ben', 'GET', '/api/groups');
    names = r.body.groups.map(g => g.name);
    check('ben discovers Team A, not Open Lifters', names.includes('Team A') && !names.includes('Open Lifters'), names);
    r = await call('dan', 'POST', `/api/groups/${teamA}/join`);
    check('dan cannot join Team A (404)', r.status === 404, r);
    r = await call('ben', 'POST', `/api/groups/${open}/join`);
    check('ben cannot join Open Lifters (404)', r.status === 404, r);
    r = await call('ben', 'POST', `/api/groups/${teamA}/join`);
    check('ben joins Team A', r.status === 200, r);
    r = await call('amy', 'POST', '/api/groups', { name: 'Mixed', members: ['cat'] });
    check('amy cannot add old friend cat to a group', r.status === 422 && r.body.error.code === 'groups.not_friends', r);
  } finally {
    server.close();
  }

  // ── Flag off: stored tags are ignored, everything is public again ─────────
  const off = appWith('');
  ({ server, call } = await listen(off.app));
  try {
    console.log('— flag off');
    let r = await call('amy', 'GET', '/api/feed');
    const authors = new Set(r.body.posts.map(p => p.author));
    check('amy sees cat again', authors.has('cat'), [...authors]);
    r = await call('amy', 'GET', '/api/leaderboard/exercises?lift=squat&range=all');
    check('public board for amy', r.body.items.length === 4, r.body.items);
    r = await call('dan', 'GET', '/api/groups');
    check('Team A discoverable again', r.body.groups.some(g => g.name === 'Team A'), r.body.groups);
    r = await call('amy', 'GET', '/api/friends');
    check('friend list unscoped', r.body.friends.length === 2, r.body);
  } finally {
    server.close();
  }

  console.log(failures ? `\n${failures} failed` : '\nAll tenant scoping tests passed.');
  process.exit(failures ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
