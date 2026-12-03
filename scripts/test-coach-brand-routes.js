// HTTP tests for coach branding (src/coachBrand.js, src/routes/brand.js and
// the `brand` field on GET /api/user/plan), through the real server.js with
// the same fake-Firestore harness as test-coach-code-routes.js.
//
// Runs twice: once with COACH_BRANDING_COACHES empty (flag off: the server
// must behave exactly as before) and once with coach A on the allow-list.
//
// Run: node scripts/test-coach-brand-routes.js
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const MODE = process.env.BRAND_MODE;
if (!MODE) {
  // Parent: run each mode in its own process (the flag is read at load time).
  let failed = 0;
  for (const mode of ['off', 'on']) {
    const run = spawnSync(process.execPath, [__filename], { env: { ...process.env, BRAND_MODE: mode }, encoding: 'utf8', timeout: 120000 });
    process.stdout.write(`── flag ${mode}\n` + (run.stdout || '') + (run.status ? run.stderr || '' : ''));
    if (run.status !== 0) failed++;
  }
  console.log(failed ? `\n${failed} mode(s) failed` : '\nAll branding route tests passed.');
  process.exit(failed ? 1 : 0);
}

process.env.JWT_SECRET = 'test-secret-for-route-conversion-check';
process.env.AIRTABLE_TOKEN = 'fake-token';
process.env.AIRTABLE_BASE_ID = 'fakeBaseId';
const TEST_PORT = MODE === 'on' ? 39881 : 39882;
process.env.PORT = String(TEST_PORT);
process.env.ADMIN_USERNAMES = '';
process.env.COACH_BRANDING_COACHES = MODE === 'on' ? 'uCoachA' : '';
process.env.INTAKE_COACH_USERNAME = 'coachb'; // the default intake coach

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
function collection(colPath) {
  store[colPath] = store[colPath] || {};
  const filters = [];
  let limitN = null;
  let order = null;
  let afterId = null;
  const api = {
    doc(id) {
      const docId = id || `auto_${Math.random().toString(36).slice(2, 8)}`;
      return docRefFor(colPath, docId);
    },
    async get() { // naive: single orderBy, == filters, startAfter(snapshot), limit
      let entries = Object.entries(store[colPath] || {});
      for (const [field, value] of filters) {
        entries = entries.filter(([, data]) => data?.[field] === value);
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
    orderBy(field, dir) { order = [field, dir || 'asc']; return this; },
    startAfter(snap) { afterId = snap.id; return this; },
    where(field, op, value) { filters.push([field, value]); return this; },
    limit(n) { limitN = n; return this; }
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


store['usernames'] = {
  coacha: { uid: 'uCoachA' }, coachb: { uid: 'uCoachB' },
  amy: { uid: 'uAmy' }, ben: { uid: 'uBen' }, cat: { uid: 'uCat' },
};
store['users'] = {
  uCoachA: { username: 'coacha', userPlan: 'coach' },
  uCoachB: { username: 'coachb', userPlan: 'coach' },
  uAmy: { username: 'amy' }, uBen: { username: 'ben' }, uCat: { username: 'cat' },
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


function raw(urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ port: TEST_PORT, path: urlPath }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

function png(w, h) {
  const buf = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8); buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(w, 16); buf.writeUInt32BE(h, 20);
  return `data:image/png;base64,${buf.toString('base64')}`;
}
const BRAND = { displayName: 'Iron Coaching', accentColor: '#3d9d73', welcomeText: 'Welcome to the team', slug: 'iron', logo: png(256, 256) };
const tick = () => new Promise(r => setTimeout(r, 20)); // fire-and-forget refreshes
const INTAKE = require('./fixtures/intake-calculations.json').berekenClient[0].args[0];
const intakeBody = brand => ({ intake: INTAKE, consents: { healthData: true, version: 'test' }, ...(brand !== undefined ? { brand } : {}) });
const leadCount = uid => Object.keys(store[`coaches/${uid}/leads`] || {}).length;

(async () => {
  const results = [];
  const check = (label, cond, extra) => results.push({ label, pass: !!cond, extra });

  // Link amy to coach A by code, as the real flow does.
  let r = await req('GET', '/api/coach/code', tok('coacha'));
  const codeA = r.body?.code;
  r = await req('POST', '/api/client/coach-code', tok('amy'), { code: codeA });
  check('amy redeems coach A’s code', r.status === 200, r.body);

  if (MODE === 'off') {
    r = await req('GET', '/api/coach/brand', tok('coacha'));
    check('flag off: GET /api/coach/brand is 404', r.status === 404, r.body);
    r = await req('PUT', '/api/coach/brand', tok('coacha'), BRAND);
    check('flag off: PUT /api/coach/brand is 404', r.status === 404, r.body);
    r = await req('GET', '/api/coach/brand', tok('amy'));
    check('flag off: a non-coach also gets 404 (not 403)', r.status === 404, r.body);
    r = await req('GET', '/api/brand/iron');
    check('flag off: public brand is 404', r.status === 404, r.body);
    for (const who of ['amy', 'coacha', 'cat']) {
      r = await req('GET', '/api/user/plan', tok(who));
      check(`flag off: /api/user/plan for ${who} has no brand key`, r.status === 200 && !('brand' in r.body), r.body);
    }
    check('flag off: no branding data written', !store['coachBrands'] || !Object.keys(store['coachBrands']).length);
    r = await req('POST', '/api/intake', null, intakeBody());
    check('flag off: a plain intake still goes to the default coach', r.status === 201 && leadCount('uCoachB') === 1, r.body);
    r = await req('POST', '/api/intake', null, intakeBody('iron'));
    check('flag off: a branded intake is refused, not sent to the default coach', r.status === 404 && leadCount('uCoachB') === 1, r.body);
    check('flag off: no tenant tags written', !store['socialTenants'] || !Object.keys(store['socialTenants']).length);
  } else {
    r = await req('GET', '/api/coach/brand', tok('amy'));
    check('a client without the Coach plan cannot use the brand routes (403)', r.status === 403, r.body);
    r = await req('GET', '/api/coach/brand', tok('coachb'));
    check('coach B (not allow-listed) gets 404', r.status === 404, r.body);
    r = await req('GET', '/api/coach/brand', tok('coacha'));
    check('coach A starts with no brand', r.status === 200 && r.body.brand === null, r.body);

    r = await req('PUT', '/api/coach/brand', tok('coacha'), { ...BRAND, accentColor: '#101418' });
    check('too dark accent rejected (422)', r.status === 422 && r.body.error.code === 'brand.accent_low_contrast', r.body);
    r = await req('PUT', '/api/coach/brand', tok('coacha'), { ...BRAND, logo: png(1024, 1024) });
    check('oversized logo rejected (422)', r.status === 422 && r.body.error.code === 'brand.logo_too_big_px', r.body);
    r = await req('PUT', '/api/coach/brand', tok('coacha'), BRAND);
    check('coach A saves a brand', r.status === 200 && r.body.brand?.displayName === 'Iron Coaching' && r.body.brand?.hasLogo, r.body);
    check('stored under coach A only', !!store['coachBrands']?.uCoachA && !store['coachBrands']?.uCoachB);
    const logoPath = r.body.brand?.logoPath;
    await tick();

    // Routes only ever use the caller's own uid, whatever the request says.
    r = await req('PUT', '/api/coach/brand?coachUid=uCoachA', tok('coachb'), { ...BRAND, coachUid: 'uCoachA', displayName: 'Hijack' });
    check('coach B cannot write coach A’s brand', r.status === 404 && store['coachBrands'].uCoachA.displayName === 'Iron Coaching', r.body);

    r = await req('GET', '/api/brand/IRON');
    check('public brand by slug', r.status === 200 && r.body.brand?.displayName === 'Iron Coaching'
      && r.body.brand?.accentColor === '#3d9d73' && r.body.brand?.logoPath === logoPath, r.body);
    check('public brand never names the coach uid', !JSON.stringify(r.body).includes('uCoachA'));
    r = await req('GET', '/api/brand/nobody-here');
    check('unknown slug → 404', r.status === 404);
    const logo = await raw(logoPath);
    check('logo served as PNG with a long cache', logo.status === 200 && logo.headers['content-type'] === 'image/png'
      && /immutable/.test(logo.headers['cache-control'] || ''), logo.headers);

    r = await req('POST', '/api/intake', null, intakeBody('iron'));
    check('branded intake lead goes to coach A', r.status === 201 && leadCount('uCoachA') === 1 && leadCount('uCoachB') === 0, r.body);
    r = await req('POST', '/api/intake', null, intakeBody());
    check('plain intake still goes to the default coach', r.status === 201 && leadCount('uCoachB') === 1 && leadCount('uCoachA') === 1, r.body);
    r = await req('POST', '/api/intake', null, intakeBody('no-such-coach'));
    check('unknown brand slug → 404, no lead anywhere', r.status === 404 && leadCount('uCoachA') === 1 && leadCount('uCoachB') === 1, r.body);

    r = await req('GET', '/api/user/plan', tok('coacha'));
    check('coach sees their own brand in the plan', r.body.brand?.role === 'coach' && r.body.brand?.displayName === 'Iron Coaching', r.body.brand);
    r = await req('GET', '/api/user/plan', tok('amy'));
    check('active linked client gets the brand', r.body.brand?.role === 'client' && r.body.brand?.logoPath === logoPath, r.body.brand);
    check('plan brand never names the coach uid', !JSON.stringify(r.body.brand).includes('uCoachA'));
    check('client is tagged with coach A’s tenant', store['socialTenants']?.amy?.tenant === 'uCoachA' && store['users'].uAmy.tenant === 'uCoachA');
    r = await req('GET', '/api/user/plan', tok('cat'));
    check('unlinked user gets brand: null', r.status === 200 && r.body.brand === null, r.body);

    // Volume leaderboard (leaderboard.js): amy sees her coach's community only.
    Object.assign(store['users'].uAmy, { totalVolume: 5000, workoutCount: 3 });
    Object.assign(store['users'].uCat, { totalVolume: 9000, workoutCount: 5 });
    r = await req('GET', '/leaderboard', tok('amy'));
    check('branded amy’s volume leaderboard is her tenant only', r.status === 200 && r.body.items?.map(i => i.username).join() === 'amy', r.body);
    r = await req('GET', '/leaderboard', tok('cat'));
    const names = (r.body.items || []).map(i => i.username);
    check('public volume leaderboard still lists amy and cat', names.includes('amy') && names.includes('cat'), r.body);

    // Coach A's plan lapses → paused → no brand. Redeeming re-checks the
    // coach's plan fresh, which also refreshes the cached check.
    store['users'].uCoachA.userPlan = 'free';
    await req('POST', '/api/client/coach-code', tok('ben'), { code: codeA });
    r = await req('GET', '/api/user/plan', tok('amy'));
    check('paused client (coach plan lapsed) gets brand: null', r.body.coachPro?.status === 'paused' && r.body.brand === null, r.body);
    check('paused client loses the tenant tag', !store['socialTenants']?.amy);
    store['users'].uCoachA.userPlan = 'coach';
    r = await req('POST', '/api/client/coach-code', tok('ben'), { code: codeA });
    check('ben redeems once the coach resubscribes', r.status === 200, r.body);
    r = await req('GET', '/api/user/plan', tok('amy'));
    check('brand back once the coach resubscribes', r.body.brand?.role === 'client', r.body);

    // Coach removes amy → revoked → no brand.
    r = await req('DELETE', '/api/coach/clients/uAmy', tok('coacha'));
    check('coach unlinks amy', r.status === 200, r.body);
    await tick();
    check('unlink clears the tenant tag', !store['socialTenants']?.amy);
    r = await req('GET', '/api/user/plan', tok('amy'));
    check('revoked client gets brand: null', r.body.coachPro?.status === 'revoked' && r.body.brand === null, r.body);

    // Removing the brand frees the slug and unbrands every client.
    r = await req('GET', '/api/user/plan', tok('ben'));
    check('ben is branded first', r.body.brand?.role === 'client', r.body);
    r = await req('DELETE', '/api/coach/brand', tok('coacha'));
    check('coach A removes the brand', r.status === 200 && !store['coachBrands']?.uCoachA);
    await tick();
    check('removal clears linked clients’ tenant tags', !store['socialTenants']?.ben);
    r = await req('GET', '/api/brand/iron');
    check('slug gone after removal', r.status === 404);
    r = await req('GET', '/api/user/plan', tok('ben'));
    check('no brand for ben once the coach removed it', r.body.brand === null, r.body);
  }

  const failed = results.filter(x => !x.pass);
  for (const x of results) console.log(`${x.pass ? 'PASS' : 'FAIL'} ${x.label}${x.pass ? '' : ' ' + JSON.stringify(x.extra || '')}`);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  server.close();
  process.exit(failed.length ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
