// HTTP tests for clients a coach sets up before they have an account
// (src/managedClients.js): create, work on them, connect to a real account.
// Same fake-Firestore harness as test-coach-code-routes.js.
//
// Run: node scripts/test-managed-clients.js
const path = require('path');
const http = require('http');

process.env.JWT_SECRET = 'test-secret-for-route-conversion-check';
process.env.AIRTABLE_TOKEN = 'fake-token';
process.env.AIRTABLE_BASE_ID = 'fakeBaseId';
const TEST_PORT = 39893;
process.env.PORT = String(TEST_PORT);
process.env.ADMIN_USERNAMES = 'Bossman'; // an admin with no plan of their own

const BACKEND_DIR = path.join(__dirname, '..');
const firebasePath = path.join(BACKEND_DIR, 'firebaseAdmin.js');

// ── Fake Firestore ───────────────────────────────────────────────────────────
const store = {}; // collectionPath -> { docId -> data }
let usernameReads = 0; // reads of usernames/* (resolveFirestoreUid cache check)
function docRefFor(colPath, docId) {
  return {
    id: docId,
    __colPath: colPath,
    async get() {
      if (colPath === 'usernames') usernameReads++;
      const data = store[colPath][docId];
      return { id: docId, exists: !!data, get: (f) => data?.[f], data: () => data };
    },
    async set(data, opts) {
      const prev = store[colPath][docId] || {};
      const resolved = {};
      for (const [k, v] of Object.entries(data)) {
        resolved[k] = v && typeof v === 'object' && '__increment' in v ? (Number(prev[k]) || 0) + v.__increment : v;
      }
      store[colPath][docId] = opts?.merge ? { ...prev, ...resolved } : resolved;
    },
    async create(data) {
      if (store[colPath][docId]) { const e = new Error('6 ALREADY_EXISTS'); e.code = 6; throw e; }
      store[colPath][docId] = { ...data };
    },
    async delete() { delete store[colPath][docId]; },
    collection(subPath) { return collection(`${colPath}/${docId}/${subPath}`); }
  };
}
// Queries are immutable, as in Firestore: where() etc. return a new one.
function collection(colPath, q = {}) {
  store[colPath] = store[colPath] || {};
  const { filters = [], limitN = null, order = null, afterId = null } = q;
  const next = more => collection(colPath, { filters, limitN, order, afterId, ...more });
  const api = {
    doc(id) {
      const docId = id || `auto_${Math.random().toString(36).slice(2, 8)}`;
      return docRefFor(colPath, docId);
    },
    async listDocuments() { return Object.keys(store[colPath] || {}).map(id => docRefFor(colPath, id)); },
    async get() { // naive: single orderBy, == filters, startAfter(snapshot), limit
      let entries = Object.entries(store[colPath] || {});
      for (const [field, value, op] of filters) {
        entries = entries.filter(([, data]) => (op === '>=' ? data?.[field] >= value : data?.[field] === value));
      }
      if (order) {
        const [field, dir] = order;
        entries.sort(([ia, a], [ib, b]) => {
          const x = a?.[field], y = b?.[field];
          const c = x === y ? (ia < ib ? -1 : ia > ib ? 1 : 0) : (x == null ? -1 : y == null ? 1 : x < y ? -1 : 1);
          return dir === 'desc' ? -c : c;
        });
      }
      if (afterId != null) {
        const i = entries.findIndex(([id]) => id === afterId);
        if (i !== -1) entries = entries.slice(i + 1);
      }
      if (limitN != null) entries = entries.slice(0, limitN);
      const docs = entries.map(([id, data]) => ({
        id, get: (f) => data[f], data: () => data, ref: docRefFor(colPath, id)
      }));
      return { docs, empty: docs.length === 0 };
    },
    orderBy: (field, dir) => next({ order: [field, dir || 'asc'] }),
    startAfter: snap => next({ afterId: snap.id }),
    where: (field, op, value) => next({ filters: [...filters, [field, value, op]] }),
    limit: n => next({ limitN: n })
  };
  return api;
}
function batch() {
  const ops = [];
  return {
    set(docRef, data, opts) { ops.push(() => docRef.set(data, opts)); return this; },
    delete(docRef) { ops.push(() => docRef.delete()); return this; },
    async commit() { for (const op of ops) await op(); }
  };
}
// Minimal recursiveDelete: removes the doc itself plus every collection this
// harness has created under it (docRefFor's .collection() names them
// `${parentColPath}/${docId}/${subName}`, so a simple path-prefix match finds
// all of them without needing a real Firestore tree walk).
async function recursiveDelete(docRef) {
  const prefix = `${docRef.__colPath}/${docRef.id}`;
  if (store[docRef.__colPath]) delete store[docRef.__colPath][docRef.id];
  for (const key of Object.keys(store)) {
    if (key === prefix || key.startsWith(`${prefix}/`)) delete store[key];
  }
}
// Transactions: reads go straight through, writes are applied at the end.
async function runTransaction(fn) {
  const writes = [];
  const tx = {
    get: (ref) => ref.get(),
    set(ref, data, opts) { writes.push(() => ref.set(data, opts)); return tx; }
  };
  const result = await fn(tx);
  for (const w of writes) await w();
  return result;
}
const getAll = (...refs) => Promise.all(refs.map(r => r.get()));
const fakeDb = { collection, batch, recursiveDelete, runTransaction, getAll };

require.cache[require.resolve(firebasePath)] = {
  id: firebasePath, filename: firebasePath, loaded: true,
  exports: {
    // getUser/setCustomUserClaims/deleteUser: minimal stubs so
    // applyEntitlement() and DELETE /account can run end-to-end here too,
    // not just the Firestore-only routes the rest of this harness covers.
    auth: {
      // Only the signup-consent tests use a Firebase ID token; every other
      // token is rejected here exactly as before (no verifyIdToken stub).
      verifyIdToken: async (t) => {
        if (t === 'fb-signup-token') return { uid: 'uidSignup1', email: 'new@example.com', email_verified: false };
        throw new Error('not a firebase token');
      },
      getUser: async () => ({ customClaims: {} }),
      setCustomUserClaims: async () => {},
      deleteUser: async () => {}
    },
    db: fakeDb, FieldValue: { serverTimestamp: () => 'TS', increment: (n) => ({ __increment: n }) }, firebaseEnabled: true, projectId: 'test-project', initError: null
  }
};

// Mock the 'airtable' package too — verifyCoachClientLink() deliberately
// always checks Airtable's CoachClients table regardless of migration status
// (that relationship isn't in Firestore yet), so testing /coach/workouts
// needs a controllable fake link result rather than a real network call.
const airtablePath = require.resolve('airtable', { paths: [BACKEND_DIR] });
class FakeAirtable {
  base() {
    return (tableName) => ({
      select() {
        return {
          async firstPage() {
            if (tableName === 'CoachClients') {
              // always "linked", and resolves to the migrated coach so
              // GET /exercise-videos's cross-coach lookup can reach Firestore
              const fields = { CoachId: 'migrateduser' };
              return [{ id: 'link1', fields, get: (f) => fields[f] }];
            }
            return [];
          },
          all: async () => []
        };
      }
    });
  }
}
require.cache[airtablePath] = { id: airtablePath, filename: airtablePath, loaded: true, exports: FakeAirtable };

store['usernames'] = { coachy: { uid: 'uCoach' }, athlete: { uid: 'uAth' }, other: { uid: 'uOther' }, bossman: { uid: 'uAdmin' }, adminclient: { uid: 'uAdminClient' } };
store['users'] = {
  uCoach: { username: 'coachy', userPlan: 'coach' },
  uAth: { username: 'athlete' },
  uOther: { username: 'other' },
  uAdmin: { username: 'bossman' },
  uAdminClient: { username: 'adminclient' },
};

const jwt = require(path.join(BACKEND_DIR, 'node_modules/jsonwebtoken'));
const tok = name => jwt.sign({ id: 'rec_' + name, username: name }, process.env.JWT_SECRET);

const app = require(path.join(BACKEND_DIR, 'server.js'));
const server = app.listen(TEST_PORT);

function req(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      method, port: TEST_PORT, path: urlPath, headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {})
      }
    }, res => {
      let chunks = '';
      res.on('data', c => chunks += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(chunks) }); } catch { resolve({ status: res.statusCode, body: chunks }); } });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  const results = [];
  const check = (label, cond, extra) => results.push({ label, pass: !!cond, extra });

  const roster = () => store['coaches/uCoach/clients'] || {};
  const notices = () => Object.entries(store).filter(([k]) => /notification/i.test(k)).flatMap(([, d]) => Object.values(d));

  let r = await req('POST', '/api/coach/managed-clients', tok('athlete'), { name: 'Sam' });
  check('needs the Coach plan (403)', r.status === 403);
  r = await req('POST', '/api/coach/managed-clients', tok('coachy'), { name: '   ' });
  check('needs a name (422)', r.status === 422);
  r = await req('POST', '/api/coach/managed-clients', tok('coachy'), { name: 'Sam', email: 'nope' });
  check('bad email refused (422)', r.status === 422);

  // The typed name equals another user's username on purpose.
  store['coaches/uCoach/leads'] = { lead1: { name: 'Other', status: 'new' } };
  r = await req('POST', '/api/coach/managed-clients', tok('coachy'), { name: 'other', email: 'sam@example.com', leadId: 'lead1' });
  const id = r.body?.client?.clientUid || r.body?.client?.id;
  const code = (r.body?.client?.connectCode || '').replace('-', '');
  check('client created', r.status === 201 && /^mc_[0-9a-f]{20}$/.test(id || '') && code.length === 8 && r.body.client.status === 'managed', r.body);
  check('link carries the code', r.body?.client?.connectUrl === `https://pocketcoachcoms.org/invite/?client=${code}`);
  check('lead marked converted', store['coaches/uCoach/leads'].lead1.status === 'converted');
  r = await req('GET', '/api/coach/clients', tok('coachy'));
  check('on the roster with no alert', r.body?.clients?.length === 1 && r.body.clients[0].status === 'managed' && r.body.clients[0].alertStatus !== 'action', r.body);

  r = await req('PATCH', `/api/coach/clients/${id}`, tok('coachy'), { macroTargets: { calories: 2500, protein: 180, carbs: 250, fat: 70 }, trainingMode: 'offseason' });
  check('coach sets macros', r.status === 200 && store[`users/${id}/coachAssignment`]?.uCoach?.macroTargets?.calories === 2500, r.body);
  r = await req('POST', `/api/coach/clients/${id}/notes`, tok('coachy'), { text: 'Welcome aboard' });
  check('coach writes a message', r.status < 300 && Object.keys(store[`users/${id}/coachNotes`] || {}).length === 1, r.body);
  r = await req('GET', `/api/coach/clients/${id}/messages`, tok('coachy'));
  check('coach reads the thread', r.status === 200 && JSON.stringify(r.body).includes('Welcome aboard'), r.body);
  r = await req('POST', `/api/coach/clients/${id}/checkin-request`, tok('coachy'), {});
  check('no check-in request without an account (404)', r.status === 404);
  r = await req('POST', '/coach/workouts', tok('coachy'), { clientUid: id, date: '2026-12-30', title: 'Push', workout: { id: 'w1', exercises: [{ name: 'Bench', sets: [{ reps: 5, weight: 100 }] }] } });
  check('coach logs a workout', r.status === 200 && !!store[`users/${id}/workouts`]?.['coach-uCoach-w1'], r.body);
  r = await req('GET', `/api/coach/workout-log/${id}?days=180`, tok('coachy'));
  check('coach reads that log', r.status === 200, r.body);
  check('no user doc is made for the set-up client', !store.users[id]);
  check('nobody called "other" was notified', notices().length === 0, notices());

  store['coaches/uCoach/groups'] = { g1: { name: 'A', clientUids: [id, 'x'] } };
  store['coaches/uCoach/events'] = { e1: { title: 'Call', clientUid: id } };
  store['coaches/uCoach/vault'] = { v1: { title: 'Doc', clientUids: [id] } };
  store['coaches/uCoach/nutritionPlans'] = { n1: { clientUid: id, clientName: 'other' }, n0: { clientUid: 'uAth', clientName: 'athlete' } };
  store['coaches/uCoach/plans'] = { p1: { clientUid: id, client: { uid: id }, status: 'published' }, p0: { clientUid: 'uAth', client: { uid: 'uAth' }, status: 'published' } };
  store[`users/${id}/plans`] = { p1: { status: 'published', client: { uid: id, coachUid: 'uCoach' } } };
  store[`users/${id}/planFiles`] = { p1: { data: 'pdf' } };
  store['users/uAth/plans'] = { p0: { status: 'published', client: { uid: 'uAth', coachUid: 'uCoach' } } };
  store[`coaches/uCoach/clients/${id}/checkInRecords`] = { '2026-12-01': { notes: 'start' } };
  store[`coaches/uCoach/clients/${id}/checkInPhotos`] = { ph1: { image: 'x' } };
  roster()[id].coachPhotoIndex = { '2026-12-01': ['ph1'] };

  // Codes
  r = await req('PATCH', `/api/coach/managed-clients/${id}`, tok('coachy'), { name: 'Sam Smith' });
  check('rename', r.status === 200 && roster()[id].athleteDisplayName === 'Sam Smith' && roster()[id].email === 'sam@example.com', r.body);
  r = await req('POST', `/api/coach/managed-clients/${id}/code`, tok('coachy'));
  const code2 = (r.body?.client?.connectCode || '').replace('-', '');
  check('new code', r.status === 200 && code2.length === 8 && code2 !== code, r.body);
  r = await req('GET', `/api/client/connect/${code}`, tok('athlete'));
  check('old code is dead (404)', r.status === 404);
  r = await req('GET', `/api/client/connect/${code2}`, tok('athlete'));
  check('preview names the coach', r.status === 200 && r.body.coachUsername === 'coachy' && r.body.name === 'Sam Smith', r.body);
  check('preview links nothing', !store['users/uAth/coachInvites']?.uCoach);
  r = await req('POST', '/api/client/connect', tok('coachy'), { code: code2 });
  check('coach cannot connect their own client (422)', r.status === 422 && !store.clientConnectCodes[code2].claimedBy, r.body);

  // Connecting. This athlete already has a pending invite from the coach.
  roster().uAth = { athleteDisplayName: 'athlete', status: 'pending', invitedAt: 'T0', coachPhotoIndex: { '2026-12-01': ['old'] } };
  store['users/uAth/coachAssignment'] = { uCoach: { macroTargets: { calories: 1 }, roadmap: { phases: [] } } };
  const other = await req('GET', `/api/client/connect/${code2}`, tok('other'));
  check('any account may preview an unused code', other.status === 200);
  r = await req('POST', '/api/client/connect', tok('athlete'), { code: code2.toLowerCase() });
  check('client connects', r.status === 200 && r.body.connected && r.body.coachUsername === 'coachy', r.body);
  const c = roster().uAth;
  check('roster entry is the real account', c.status === 'active' && c.athleteDisplayName === 'athlete' && c.setupName === 'Sam Smith' && c.trainingMode === 'offseason' && !c.connectCode, c);
  check('photo dates from both are kept', JSON.stringify(c.coachPhotoIndex['2026-12-01']) === '["old","ph1"]', c);
  check('client side is active', store['users/uAth/coachInvites'].uCoach.status === 'active');
  const a = store['users/uAth/coachAssignment'].uCoach;
  check('assignment moved, rest kept', a.macroTargets.calories === 2500 && !!a.roadmap, a);
  check('messages moved', Object.values(store['users/uAth/coachNotes']).some(n => JSON.stringify(n).includes('Welcome aboard')));
  check('workout moved and counted once', !!store['users/uAth/workouts']['coach-uCoach-w1'] && store.users.uAth.workoutCount === 1, store.users.uAth);
  check('plan moved, older one superseded', store['users/uAth/plans'].p1.client.uid === 'uAth' && store['users/uAth/plans'].p0.status === 'superseded' && store['coaches/uCoach/plans'].p0.status === 'superseded' && store['coaches/uCoach/plans'].p1.clientUid === 'uAth' && !!store['users/uAth/planFiles'].p1);
  check('records and photos moved', !!store['coaches/uCoach/clients/uAth/checkInRecords']['2026-12-01'] && !!store['coaches/uCoach/clients/uAth/checkInPhotos'].ph1);
  check('coach lists point at the account', JSON.stringify([store['coaches/uCoach/groups'].g1.clientUids, store['coaches/uCoach/events'].e1.clientUid, store['coaches/uCoach/vault'].v1.clientUids]) === '[["uAth","x"],"uAth",["uAth"]]');
  check('nutrition plan moved', store['coaches/uCoach/nutritionPlans'].n1.clientUid === 'uAth' && store['coaches/uCoach/nutritionPlans'].n1.clientName === 'athlete' && store['coaches/uCoach/nutritionPlans'].n0.clientUid === '');
  check('the row says which set-up client it was', c.connectedFrom === id);
  delete c.connectedFrom;
  const left = Object.entries(store).filter(([k, d]) => k.includes(id) || Object.keys(d).includes(id) || JSON.stringify(d).includes(id)).map(([k]) => k);
  check('nothing is left under the set-up id', left.length === 0, left);
  check('the code is used up', !store.clientConnectCodes[code2]);
  r = await req('POST', '/api/client/connect', tok('other'), { code: code2 });
  check('a second account cannot use it (404)', r.status === 404);

  // The old coach-code field takes it too, and a stopped run can be finished.
  r = await req('POST', '/api/coach/managed-clients', tok('coachy'), { name: 'Two' });
  const id2 = r.body.client.clientUid || r.body.client.id;
  const c2 = r.body.client.connectCode;
  store.clientConnectCodes[c2.replace('-', '')].claimedBy = 'uAth';
  r = await req('POST', '/api/client/connect', tok('other'), { code: c2 });
  check('a code being used by someone else is refused', r.status === 404);
  store.clientConnectCodes[c2.replace('-', '')].claimedBy = 'uOther';
  const realDelete = fakeDb.recursiveDelete;
  fakeDb.recursiveDelete = async () => { throw new Error('down'); };
  r = await req('POST', '/api/client/connect', tok('other'), { code: c2 });
  check('a failure is reported', r.status === 500, r.body);
  fakeDb.recursiveDelete = realDelete;
  r = await req('POST', '/api/client/coach-code', tok('other'), { code: c2 });
  check('trying again finishes it, from the coach-code field', r.status === 200 && r.body.connected && roster().uOther?.status === 'active' && !roster()[id2] && !store.clientConnectCodes[c2.replace('-', '')], r.body);

  // Removing
  const before = notices().length;
  r = await req('POST', '/api/coach/managed-clients', tok('coachy'), { name: 'athlete' });
  const id3 = r.body.client.clientUid || r.body.client.id;
  await req('POST', `/api/coach/clients/${id3}/notes`, tok('coachy'), { text: 'x' });
  r = await req('DELETE', `/api/coach/clients/${id3}`, tok('coachy'));
  check('coach removes a set-up client, nobody is told', r.status === 200 && !roster()[id3] && !store[`users/${id3}/coachNotes`] && Object.keys(store.clientConnectCodes).length === 0 && notices().length === before, notices());
  r = await req('PATCH', '/api/coach/managed-clients/uAth', tok('coachy'), { name: 'X' });
  check('a real client cannot be renamed (404)', r.status === 404);

  // Closing the coach account takes set-up clients along.
  r = await req('POST', '/api/coach/managed-clients', tok('coachy'), { name: 'Last' });
  const id4 = r.body.client.clientUid || r.body.client.id;
  await req('PATCH', `/api/coach/clients/${id4}`, tok('coachy'), { macroTargets: { calories: 2000, protein: 1, carbs: 1, fat: 1 } });
  r = await req('DELETE', '/account', tok('coachy'), { username: 'coachy', confirm: 'DELETE' });
  check('coach account deletion removes them', r.status === 200 && !Object.keys(store).some(k => k.includes(id4)) && Object.keys(store.clientConnectCodes).length === 0, r.body);
  const failed = results.filter(x => !x.pass);
  for (const x of results) console.log(`${x.pass ? 'PASS' : 'FAIL'} ${x.label}${x.pass ? '' : ' ' + JSON.stringify(x.extra || '')}`);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  server.close();
  process.exit(failed.length ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
