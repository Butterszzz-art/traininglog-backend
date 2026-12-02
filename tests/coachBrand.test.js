const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createCoachBrands, validateBrand, parseLogo, imageSize, contrastRatio, normalizeSlug, publicBrand,
  LOGO_MAX_BYTES,
} = require('../src/coachBrand');
const { createBrandingFlag } = require('../src/brandingFlag');
const { createSocialTenants, NO_TENANTS, LIFT_IDS } = require('../src/socialTenant');
const { LIFTS } = require('../src/routes/exerciseBoard');

// ── Fixtures ─────────────────────────────────────────────────────────────────

// Minimal in-memory Firestore: docs keyed by path, equality where() on a collection.
function fakeDb() {
  const store = new Map();
  const snap = (path) => {
    const data = store.get(path);
    return {
      id: path.split('/').pop(), exists: data !== undefined,
      data: () => (data ? { ...data } : undefined), get: k => (data ? data[k] : undefined),
    };
  };
  const doc = (path) => ({
    get: async () => snap(path),
    set: async (data, opts) => { store.set(path, opts && opts.merge ? { ...(store.get(path) || {}), ...data } : { ...data }); },
    create: async (data) => {
      if (store.has(path)) { const e = new Error('6 ALREADY_EXISTS: doc already exists'); e.code = 6; throw e; }
      store.set(path, { ...data });
    },
    delete: async () => { store.delete(path); },
    collection: name => collection(`${path}/${name}`),
  });
  const collection = (path, filters = []) => ({
    doc: id => doc(`${path}/${id}`),
    where: (field, op, value) => collection(path, [...filters, [field, value]]),
    get: async () => {
      const depth = path.split('/').length + 1;
      const docs = [...store.keys()]
        .filter(k => k.startsWith(`${path}/`) && k.split('/').length === depth)
        .map(snap)
        .filter(s => filters.every(([f, v]) => s.get(f) === v));
      return { docs, size: docs.length, empty: !docs.length };
    },
  });
  return { store, collection };
}

function pngHeader(w, h, pad = 0) {
  const buf = Buffer.alloc(33 + pad);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);
  return buf;
}
function jpegHeader(w, h) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2); sof[4] = 8;
  sof.writeUInt16BE(h, 5); sof.writeUInt16BE(w, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}
function webpHeader(w, h) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii'); buf.writeUInt32LE(22, 4); buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii'); buf.writeUInt32LE(10, 16);
  buf.writeUIntLE(w - 1, 24, 3); buf.writeUIntLE(h - 1, 27, 3);
  return buf;
}
const dataUrl = (buf, type = 'png') => `data:image/${type};base64,${buf.toString('base64')}`;
const GOOD = { displayName: 'Iron Coaching', accentColor: '#2F8A63' };

function setup({ allow = 'coachA,coachB' } = {}) {
  const db = fakeDb();
  const flag = createBrandingFlag(allow);
  let n = 0;
  const brands = createCoachBrands({ db, flag, clock: () => new Date('2026-12-02T10:00:00Z'), randomId: () => `brand${++n}xx` });
  return { db, flag, brands };
}

// ── Flag ─────────────────────────────────────────────────────────────────────

test('flag: empty is off everywhere, a list allows those coaches, * allows all', () => {
  const off = createBrandingFlag('');
  assert.equal(off.anyEnabled, false);
  assert.equal(off.enabledFor('coachA'), false);
  const some = createBrandingFlag(' coachA , coachB ');
  assert.equal(some.enabledFor('coachA'), true);
  assert.equal(some.enabledFor('coachC'), false);
  assert.equal(createBrandingFlag('*').enabledFor('anyone'), true);
  assert.equal(createBrandingFlag(undefined).anyEnabled, false);
});

// ── Validation ───────────────────────────────────────────────────────────────

test('contrast: the app green passes AA on the dark ground, dark colours fail', () => {
  assert.ok(contrastRatio('#2f8a63', '#050807') >= 4.5);
  assert.ok(contrastRatio('#1a2b4c', '#050807') < 4.5);
  assert.ok(contrastRatio('#ffffff', '#000000') > 20);
});

test('validateBrand: name length, colour format and contrast', () => {
  assert.equal(validateBrand({ ...GOOD, displayName: '  ' }).error, 'display_name_missing');
  assert.equal(validateBrand({ ...GOOD, displayName: 'x'.repeat(41) }).error, 'display_name_too_long');
  assert.equal(validateBrand({ ...GOOD, displayName: 'x'.repeat(40) }).brand.displayName.length, 40);
  assert.equal(validateBrand({ ...GOOD, accentColor: 'green' }).error, 'accent_invalid');
  assert.equal(validateBrand({ ...GOOD, accentColor: '#123' }).error, 'accent_invalid');
  assert.equal(validateBrand({ ...GOOD, accentColor: '#101820' }).error, 'accent_low_contrast');
  const ok = validateBrand(GOOD).brand;
  assert.equal(ok.accentColor, '#2f8a63', 'lower-cased');
  assert.equal(ok.logo, undefined, 'no logo field keeps the current logo');
  assert.equal(validateBrand({ ...GOOD, logo: null }).brand.logo, null);
});

test('validateBrand: welcome text and slug', () => {
  assert.equal(validateBrand({ ...GOOD, welcomeText: 'x'.repeat(281) }).error, 'welcome_too_long');
  assert.equal(validateBrand({ ...GOOD, welcomeText: 'Hi\n\n\n\nthere' }).brand.welcomeText, 'Hi\n\nthere');
  assert.equal(validateBrand({ ...GOOD, slug: 'Iron-Coaching' }).brand.slug, 'iron-coaching');
  assert.equal(validateBrand({ ...GOOD, slug: '' }).brand.slug, null);
  for (const bad of ['ab', 'iron--coach', '-iron', 'iron_coach', 'iron coach', 'admin', 'x'.repeat(41)]) {
    assert.equal(validateBrand({ ...GOOD, slug: bad }).error, 'slug_invalid', bad);
  }
  assert.equal(normalizeSlug('team-7'), 'team-7');
});

test('logo: type checked on the file signature, size and pixel limits', () => {
  assert.equal(parseLogo(dataUrl(pngHeader(512, 512))).mime, 'image/png');
  assert.equal(parseLogo(dataUrl(jpegHeader(300, 200), 'jpeg')).mime, 'image/jpeg');
  assert.equal(parseLogo(dataUrl(webpHeader(256, 256), 'webp')).mime, 'image/webp');
  assert.equal(parseLogo(dataUrl(pngHeader(513, 100))).error, 'logo_too_big_px');
  assert.equal(parseLogo(dataUrl(jpegHeader(100, 600), 'jpeg')).error, 'logo_too_big_px');
  assert.equal(parseLogo(dataUrl(pngHeader(100, 100, LOGO_MAX_BYTES))).error, 'logo_too_large');
  assert.equal(parseLogo(dataUrl(Buffer.from('GIF89a……'), 'png')).error, 'logo_invalid', 'GIF bytes labelled as PNG');
  assert.equal(parseLogo('data:image/svg+xml;base64,PHN2Zz4=').error, 'logo_invalid');
  assert.equal(parseLogo('https://example.com/logo.png').error, 'logo_invalid');
  assert.deepEqual(imageSize(webpHeader(40, 30), 'webp'), { width: 40, height: 30 });
});

// ── Storage ──────────────────────────────────────────────────────────────────

test('save → bySlug → readLogo; publicBrand never leaks the coach uid', async () => {
  const { brands } = setup();
  const input = validateBrand({ ...GOOD, slug: 'iron', welcomeText: 'Welcome!', logo: dataUrl(pngHeader(64, 64)) }).brand;
  const { brand } = await brands.save('coachA', input);
  assert.equal(brand.logo.version, 1);
  const found = await brands.bySlug('IRON');
  assert.equal(found.coachUid, 'coachA');
  const pub = publicBrand(found.brand);
  assert.deepEqual(Object.keys(pub).sort(), ['accentColor', 'displayName', 'logoPath', 'slug', 'welcomeText']);
  assert.ok(!JSON.stringify(pub).includes('coachA'));
  assert.equal(pub.logoPath, '/api/brand/logo/brand1xx?v=1');
  const logo = await brands.readLogo('brand1xx');
  assert.equal(logo.mime, 'image/png');
});

test('a new logo bumps the version; null removes it; omitted keeps it', async () => {
  const { brands, db } = setup();
  await brands.save('coachA', validateBrand({ ...GOOD, logo: dataUrl(pngHeader(64, 64)) }).brand);
  let { brand } = await brands.save('coachA', validateBrand({ ...GOOD, logo: dataUrl(pngHeader(32, 32)) }).brand);
  assert.equal(brand.logo.version, 2);
  ({ brand } = await brands.save('coachA', validateBrand({ ...GOOD, displayName: 'Renamed' }).brand));
  assert.equal(brand.logo.version, 2, 'kept');
  ({ brand } = await brands.save('coachA', validateBrand({ ...GOOD, logo: null }).brand));
  assert.equal(brand.logo, null);
  assert.equal(db.store.has(`brandLogos/${brand.brandId}`), false);
});

test('slugs are unique: coach B cannot take or free coach A’s slug', async () => {
  const { brands, db } = setup();
  await brands.save('coachA', validateBrand({ ...GOOD, slug: 'iron' }).brand);
  const taken = await brands.save('coachB', validateBrand({ ...GOOD, slug: 'iron' }).brand);
  assert.equal(taken.error, 'slug_taken');
  assert.equal(db.store.get('brandSlugs/iron').coachUid, 'coachA');
  await brands.remove('coachB');
  assert.equal(db.store.get('brandSlugs/iron').coachUid, 'coachA');
  // Changing your own slug frees the old one.
  await brands.save('coachA', validateBrand({ ...GOOD, slug: 'iron-2' }).brand);
  assert.equal(db.store.has('brandSlugs/iron'), false);
  assert.equal((await brands.save('coachB', validateBrand({ ...GOOD, slug: 'iron' }).brand)).brand.slug, 'iron');
});

test('each coach only reads and writes their own brand document', async () => {
  const { brands } = setup();
  await brands.save('coachA', validateBrand({ ...GOOD, displayName: 'A brand' }).brand);
  await brands.save('coachB', validateBrand({ ...GOOD, displayName: 'B brand' }).brand);
  assert.equal((await brands.get('coachA')).displayName, 'A brand');
  assert.equal((await brands.get('coachB')).displayName, 'B brand');
  await brands.remove('coachB');
  assert.equal((await brands.get('coachA')).displayName, 'A brand');
});

test('flag off or coach not allow-listed: no public brand, no logo, no resolve', async () => {
  const { brands } = setup();
  await brands.save('coachC', validateBrand({ ...GOOD, slug: 'cee', logo: dataUrl(pngHeader(8, 8)) }).brand);
  assert.equal(await brands.bySlug('cee'), null, 'coachC is not on the allow-list');
  assert.equal(await brands.readLogo('brand1xx'), null);
  const db = fakeDb();
  const off = createCoachBrands({ db, flag: createBrandingFlag('') });
  assert.equal(await off.resolveFor('u1', { isCoach: true, coachIsActive: async () => true }), null);
});

// ── Who sees which brand ─────────────────────────────────────────────────────

async function linkedClient({ status = 'active', viaCode = true, coach = 'coachA' } = {}) {
  const ctx = setup();
  await ctx.brands.save('coachA', validateBrand(GOOD).brand);
  if (viaCode) ctx.db.store.set('users/client1/entitlements/coach_code', { ref: coach, status });
  ctx.db.store.set(`users/client1/coachInvites/${coach}`, { status: status === 'revoked' ? 'removed' : 'active', acceptedAt: new Date() });
  return ctx;
}
const active = async () => true;

test('resolveFor: an active coach-code client gets the coach’s brand', async () => {
  const { brands } = await linkedClient();
  const r = await brands.resolveFor('client1', { coachIsActive: active });
  assert.equal(r.role, 'client');
  assert.equal(r.coachUid, 'coachA');
  assert.equal(r.brand.displayName, 'Iron Coaching');
});

test('resolveFor: paused (coach plan lapsed), revoked and unlinked clients get nothing', async () => {
  const paused = await linkedClient({ status: 'paused' });
  paused.db.store.delete('users/client1/coachInvites/coachA');
  assert.equal(await paused.brands.resolveFor('client1', { coachIsActive: async () => false }), null);
  const lapsed = await linkedClient({ viaCode: false });
  assert.equal(await lapsed.brands.resolveFor('client1', { coachIsActive: async () => false }), null, 'link active but coach lost the plan');
  const revoked = await linkedClient({ status: 'revoked' });
  assert.equal(await revoked.brands.resolveFor('client1', { coachIsActive: active }), null);
  const { brands } = setup();
  assert.equal(await brands.resolveFor('stranger', { coachIsActive: active }), null);
});

test('resolveFor: an invite-linked client (no code) gets the brand too', async () => {
  const { brands } = await linkedClient({ viaCode: false });
  assert.equal((await brands.resolveFor('client1', { coachIsActive: active })).coachUid, 'coachA');
});

test('resolveFor: a coach sees their own brand; a coach not on the allow-list does not', async () => {
  const { brands } = setup();
  await brands.save('coachA', validateBrand(GOOD).brand);
  await brands.save('coachC', validateBrand(GOOD).brand);
  assert.equal((await brands.resolveFor('coachA', { isCoach: true, coachIsActive: active })).role, 'coach');
  assert.equal(await brands.resolveFor('coachC', { isCoach: true, coachIsActive: active }), null);
  assert.equal(await brands.resolveFor('coachA', { isCoach: false, coachIsActive: active }), null, 'brand needs the Coach plan');
});

// ── Tenants ──────────────────────────────────────────────────────────────────

test('tenant lift ids match the exercise board', () => {
  assert.deepEqual([...LIFT_IDS].sort(), Object.keys(LIFTS).sort());
});

test('tenants: set writes every lookup place, clears, and is ignored when the flag is off', async () => {
  const db = fakeDb();
  db.store.set('exerciseBests/squat__amy', { lift: 'squat', user: 'amy', bestE1rm: 100 });
  const tenants = createSocialTenants({ db, flag: createBrandingFlag('coachA') });
  assert.equal(await tenants.set({ uid: 'u-amy', username: 'Amy', tenant: 'coachA' }), true);
  assert.equal(db.store.get('socialTenants/amy').tenant, 'coachA');
  assert.equal(db.store.get('users/u-amy').tenant, 'coachA');
  assert.equal(db.store.get('exerciseBests/squat__amy').tenant, 'coachA');
  assert.equal(await tenants.set({ uid: 'u-amy', username: 'Amy', tenant: 'coachA' }), false, 'no change, no writes');
  assert.equal(await tenants.activeOf('amy'), 'coachA');
  assert.equal(await tenants.crossTenant('amy', 'bob'), true);
  assert.equal(await tenants.crossTenant('bob', 'carl'), false, 'two untagged users');

  const off = createSocialTenants({ db, flag: createBrandingFlag('') });
  assert.equal(await off.activeOf('amy'), null, 'stale tag ignored with the flag off');
  assert.equal(await off.crossTenant('amy', 'bob'), false);

  await tenants.set({ uid: 'u-amy', username: 'Amy', tenant: null });
  assert.equal(db.store.has('socialTenants/amy'), false);
  assert.equal(db.store.get('users/u-amy').tenant, null);
  assert.equal(await NO_TENANTS.crossTenant('amy', 'bob'), false);
});
