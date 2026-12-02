// Per-coach branding (docs/coach-branding.md): a coach on the Coach plan sets
// a display name, logo, accent colour, welcome text and an optional slug for
// public links. Their linked clients see the app in that brand.
//
// Storage (server-only, see firestore.rules):
//   coachBrands/{coachUid}  { brandId, displayName, accentColor, welcomeText,
//                             slug|null, logo: { version, mime, bytes }|null,
//                             createdAt, updatedAt }
//   brandLogos/{brandId}    { coachUid, mime, data (base64), bytes, version }
//   brandSlugs/{slug}       { coachUid, createdAt }
//
// brandId is a random id that names the brand in public logo URLs, so a
// coach's uid is never exposed. Slugs are claimed with create(), like coach
// codes, so two coaches can never hold the same one.
const crypto = require('crypto');
const { ENTITLEMENT_ID: COACH_CODE_ENTITLEMENT } = require('./coachCode');

const DISPLAY_NAME_MAX = 40;
const WELCOME_MAX = 280;
const SLUG_MIN = 3;
const SLUG_MAX = 40;
const LOGO_MAX_BYTES = 300 * 1024;
const LOGO_MAX_PX = 512;
const MIN_CONTRAST = 4.5; // WCAG AA, normal text
const APP_GROUND = '#050807';
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX_RE = /^#?([0-9a-f]{6})$/i;
const RESERVED_SLUGS = new Set([
  'admin', 'api', 'app', 'coach', 'coaches', 'help', 'intake', 'invite', 'login',
  'pocket-coach', 'pocketcoach', 'signup', 'support', 'www',
]);
const MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

// ── Pure helpers ─────────────────────────────────────────────────────────────

function cleanLine(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max + 1);
}

// Multi-line text: keeps single newlines, strips other control characters.
function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .replace(/\n{3,}/g, '\n\n').trim().slice(0, max + 1);
}

function normalizeHex(value) {
  const m = HEX_RE.exec(String(value == null ? '' : value).trim());
  return m ? `#${m[1].toLowerCase()}` : null;
}

function relativeLuminance(hex) {
  const n = parseInt(normalizeHex(hex).slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(c => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

function contrastRatio(a, b) {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function normalizeSlug(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase();
  if (s.length < SLUG_MIN || s.length > SLUG_MAX || !SLUG_RE.test(s) || RESERVED_SLUGS.has(s)) return null;
  return s;
}

// Width and height from the image header, or null when it can't be read.
function imageSize(buf, kind) {
  try {
    if (kind === 'png') {
      if (buf.length < 24 || buf.slice(12, 16).toString('ascii') !== 'IHDR') return null;
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (kind === 'jpeg') {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) return null;
        const marker = buf[i + 1];
        if (marker === 0xff) { i += 1; continue; } // fill byte
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
        if (isSof) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        i += 2 + buf.readUInt16BE(i + 2);
      }
      return null;
    }
    if (kind === 'webp') {
      const chunk = buf.slice(12, 16).toString('ascii');
      if (chunk === 'VP8 ' && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === 'VP8L' && buf.length >= 25) {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8X' && buf.length >= 30) {
        return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      }
    }
  } catch (_) { /* truncated header */ }
  return null;
}

// A PNG/JPEG/WebP data URL, checked on the file's own signature, size and
// pixel dimensions. Returns { mime, data, bytes } or { error }.
function parseLogo(dataUrl) {
  if (typeof dataUrl !== 'string') return { error: 'logo_invalid' };
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!m) return { error: 'logo_invalid' };
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) return { error: 'logo_invalid' };
  if (buf.length > LOGO_MAX_BYTES) return { error: 'logo_too_large' };
  let kind = null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) kind = 'jpeg';
  else if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) kind = 'png';
  else if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') kind = 'webp';
  if (!kind) return { error: 'logo_invalid' };
  const size = imageSize(buf, kind);
  if (!size || !(size.width > 0) || !(size.height > 0)) return { error: 'logo_invalid' };
  if (size.width > LOGO_MAX_PX || size.height > LOGO_MAX_PX) return { error: 'logo_too_big_px' };
  return { mime: MIME[kind], data: buf.toString('base64'), bytes: buf.length };
}

const ERROR_MESSAGES = {
  display_name_missing: 'Give your brand a name.',
  display_name_too_long: `Keep the name to ${DISPLAY_NAME_MAX} characters.`,
  accent_invalid: 'Pick a colour as a hex value, like #2f8a63.',
  accent_low_contrast: 'That colour is too dark to read on the app’s dark background. Pick a lighter one.',
  welcome_too_long: `Keep the welcome text to ${WELCOME_MAX} characters.`,
  slug_invalid: `Links use ${SLUG_MIN}–${SLUG_MAX} lowercase letters, digits and single hyphens.`,
  slug_taken: 'That link is already taken. Try another.',
  logo_invalid: 'Upload the logo as a PNG, JPEG or WebP image.',
  logo_too_large: `The logo must be ${LOGO_MAX_BYTES / 1024} KB or smaller.`,
  logo_too_big_px: `The logo must be ${LOGO_MAX_PX}×${LOGO_MAX_PX} pixels or smaller.`,
};

// Body of PUT /api/coach/brand → { brand } or { error, field }.
//   brand.logo: undefined = keep the current logo, null = remove it,
//   { mime, data, bytes } = replace it.
function validateBrand(body) {
  const b = body && typeof body === 'object' ? body : {};
  const displayName = cleanLine(b.displayName, DISPLAY_NAME_MAX);
  if (!displayName) return { error: 'display_name_missing', field: 'displayName' };
  if (displayName.length > DISPLAY_NAME_MAX) return { error: 'display_name_too_long', field: 'displayName' };

  const accentColor = normalizeHex(b.accentColor);
  if (!accentColor) return { error: 'accent_invalid', field: 'accentColor' };
  if (contrastRatio(accentColor, APP_GROUND) < MIN_CONTRAST) return { error: 'accent_low_contrast', field: 'accentColor' };

  const welcomeText = cleanText(b.welcomeText, WELCOME_MAX);
  if (welcomeText.length > WELCOME_MAX) return { error: 'welcome_too_long', field: 'welcomeText' };

  let slug = null;
  if (b.slug != null && String(b.slug).trim() !== '') {
    slug = normalizeSlug(b.slug);
    if (!slug) return { error: 'slug_invalid', field: 'slug' };
  }

  let logo;
  if (b.logo === null) logo = null;
  else if (b.logo !== undefined) {
    const parsed = parseLogo(b.logo);
    if (parsed.error) return { error: parsed.error, field: 'logo' };
    logo = parsed;
  }

  return { brand: { displayName, accentColor, welcomeText, slug, logo } };
}

const logoPath = (brandId, version) => `/api/brand/logo/${encodeURIComponent(brandId)}?v=${version}`;

// What clients and public pages see. Never includes the coach's uid.
function publicBrand(doc) {
  if (!doc) return null;
  return {
    displayName: doc.displayName || '',
    accentColor: doc.accentColor || null,
    welcomeText: doc.welcomeText || '',
    slug: doc.slug || null,
    logoPath: doc.logo && doc.brandId ? logoPath(doc.brandId, doc.logo.version) : null,
  };
}

const toMillis = v => {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : t;
};

// ── Firestore ────────────────────────────────────────────────────────────────

function createCoachBrands({ db, flag, clock = () => new Date(), randomId = () => crypto.randomBytes(9).toString('base64url') }) {
  const brandRef = uid => db.collection('coachBrands').doc(uid);
  const logoRef = id => db.collection('brandLogos').doc(id);
  const slugRef = slug => db.collection('brandSlugs').doc(slug);

  async function get(coachUid) {
    if (!coachUid) return null;
    const snap = await brandRef(coachUid).get();
    return snap.exists ? snap.data() : null;
  }

  async function claimSlug(coachUid, slug) {
    try {
      await slugRef(slug).create({ coachUid, createdAt: clock() });
      return true;
    } catch (err) {
      if (!(err && (err.code === 6 || /already exists/i.test(err.message || '')))) throw err;
      const owner = await slugRef(slug).get();
      return owner.exists && owner.get('coachUid') === coachUid;
    }
  }

  async function releaseSlug(coachUid, slug) {
    if (!slug) return;
    const owner = await slugRef(slug).get();
    if (owner.exists && owner.get('coachUid') === coachUid) await slugRef(slug).delete();
  }

  // Saves a validated brand (validateBrand). Returns { brand } or { error }.
  async function save(coachUid, input) {
    const prev = await get(coachUid);
    const now = clock();
    const brandId = (prev && prev.brandId) || randomId();

    if (input.slug && input.slug !== (prev && prev.slug)) {
      if (!(await claimSlug(coachUid, input.slug))) return { error: 'slug_taken', field: 'slug' };
    }

    let logo = prev ? prev.logo || null : null;
    if (input.logo === null) {
      if (logo) await logoRef(brandId).delete();
      logo = null;
    } else if (input.logo) {
      const version = ((logo && logo.version) || 0) + 1;
      await logoRef(brandId).set({ coachUid, mime: input.logo.mime, data: input.logo.data, bytes: input.logo.bytes, version });
      logo = { version, mime: input.logo.mime, bytes: input.logo.bytes };
    }

    const doc = {
      brandId,
      displayName: input.displayName,
      accentColor: input.accentColor,
      welcomeText: input.welcomeText || '',
      slug: input.slug || null,
      logo,
      createdAt: (prev && prev.createdAt) || now,
      updatedAt: now,
    };
    await brandRef(coachUid).set(doc);
    if (prev && prev.slug && prev.slug !== doc.slug) await releaseSlug(coachUid, prev.slug);
    return { brand: doc };
  }

  // Removes the brand, its logo and its slug (also used on account deletion).
  async function remove(coachUid) {
    const prev = await get(coachUid);
    if (!prev) return false;
    if (prev.brandId) await logoRef(prev.brandId).delete();
    await releaseSlug(coachUid, prev.slug);
    await brandRef(coachUid).delete();
    return true;
  }

  // Public brand for a slug, or null (unknown slug, or branding off for that coach).
  async function bySlug(input) {
    const slug = normalizeSlug(input);
    if (!slug || !flag.anyEnabled) return null;
    const owner = await slugRef(slug).get();
    const coachUid = owner.exists ? owner.get('coachUid') : null;
    if (!coachUid || !flag.enabledFor(coachUid)) return null;
    const doc = await get(coachUid);
    return doc && doc.slug === slug ? { coachUid, brand: doc } : null;
  }

  // { mime, data, version } for a public logo URL, or null.
  async function readLogo(brandId) {
    if (!flag.anyEnabled || typeof brandId !== 'string' || !/^[A-Za-z0-9_-]{6,40}$/.test(brandId)) return null;
    const snap = await logoRef(brandId).get();
    if (!snap.exists || !flag.enabledFor(snap.get('coachUid'))) return null;
    return { mime: snap.get('mime'), data: snap.get('data'), version: snap.get('version') };
  }

  // The coaches whose brand this user should see, best first: the coach
  // whose code they redeemed (if that Pro is active), then active invite
  // links, newest first.
  async function coachCandidates(uid) {
    const out = [];
    const ent = await db.collection(`users/${uid}/entitlements`).doc(COACH_CODE_ENTITLEMENT).get();
    if (ent.exists && ent.get('status') === 'active' && ent.get('ref')) out.push(ent.get('ref'));
    const links = await db.collection(`users/${uid}/coachInvites`).where('status', '==', 'active').get();
    links.docs
      .map(d => ({ id: d.id, at: toMillis(d.get('acceptedAt')) || toMillis(d.get('invitedAt')) }))
      .sort((a, b) => b.at - a.at)
      .forEach(({ id }) => { if (!out.includes(id)) out.push(id); });
    return out;
  }

  // The brand a user sees: { role: 'coach' | 'client', coachUid, brand } or
  // null. isCoach: the user has the Coach plan. coachIsActive(coachUid): the
  // coach still has the Coach plan (cached in src/coachCode.js).
  async function resolveFor(uid, { isCoach = false, coachIsActive }) {
    if (!uid || !flag.anyEnabled) return null;
    if (isCoach && flag.enabledFor(uid)) {
      const own = await get(uid);
      if (own) return { role: 'coach', coachUid: uid, brand: own };
    }
    for (const coachUid of await coachCandidates(uid)) {
      if (coachUid === uid || !flag.enabledFor(coachUid)) continue;
      const doc = await get(coachUid);
      if (!doc) continue;
      if (!(await coachIsActive(coachUid))) continue;
      return { role: 'client', coachUid, brand: doc };
    }
    return null;
  }

  return { get, save, remove, bySlug, readLogo, resolveFor, coachCandidates };
}

module.exports = {
  createCoachBrands, validateBrand, parseLogo, imageSize, contrastRatio, normalizeHex,
  normalizeSlug, publicBrand, logoPath, ERROR_MESSAGES,
  DISPLAY_NAME_MAX, WELCOME_MAX, LOGO_MAX_BYTES, LOGO_MAX_PX, MIN_CONTRAST, APP_GROUND, RESERVED_SLUGS,
};
