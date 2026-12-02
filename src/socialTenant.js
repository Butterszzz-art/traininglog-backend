// Tenant tags for branded coaching (docs/coach-branding.md).
//
// A client whose brand comes from a coach (src/coachBrand.js resolveFor,
// role 'client') gets tenant = that coach's uid. For those clients the
// social features only show people in the same tenant. Untagged users keep
// exactly the behaviour they had before: every check below returns null for
// them, and the social routes run their original code path.
//
// Storage (server-only):
//   socialTenants/{profileKey}  { tenant, uid, updatedAt }  — lookups by username
//   users/{uid}.tenant                                        — volume leaderboard query
//   exerciseBests/{lift}__{key}.tenant                        — exercise board query
// A tenant only counts while the branding flag is on for that coach, so
// emptying the allow-list turns every check off without a data migration.
const { profileKey } = require('./routes/profiles');
const { BRANDING_OFF } = require('./brandingFlag');

const LIFT_IDS = ['squat', 'bench', 'deadlift', 'ohp', 'row'];

function createSocialTenants({ db, flag = BRANDING_OFF, clock = () => new Date() }) {
  const ref = key => db.collection('socialTenants').doc(key);
  const active = t => (t && flag.enabledFor(t) ? t : null);

  // The active tenant of one username, or null.
  async function activeOf(username) {
    if (!flag.anyEnabled) return null;
    const key = profileKey(username);
    if (!key) return null;
    const snap = await ref(key).get();
    return snap.exists ? active(snap.get('tenant')) : null;
  }

  // Map of profileKey → active tenant (null when untagged) for many usernames.
  async function activeMap(usernames) {
    const keys = [...new Set((usernames || []).map(profileKey).filter(Boolean))];
    const out = new Map(keys.map(k => [k, null]));
    if (!flag.anyEnabled || !keys.length) return out;
    const snaps = await Promise.all(keys.map(k => ref(k).get()));
    snaps.forEach((s, i) => out.set(keys[i], s.exists ? active(s.get('tenant')) : null));
    return out;
  }

  // True when two people may not connect: at least one is in a tenant and
  // they are not in the same one.
  async function crossTenant(a, b) {
    if (!flag.anyEnabled) return false;
    const [ta, tb] = await Promise.all([activeOf(a), activeOf(b)]);
    return (ta || tb) ? ta !== tb : false;
  }

  // Writes the user's tenant everywhere the social queries read it. Skips the
  // writes when nothing changed. tenant null clears it.
  async function set({ uid, username, tenant }) {
    const key = profileKey(username);
    if (!key || !uid) return false;
    const next = tenant || null;
    const snap = await ref(key).get();
    const current = snap.exists ? snap.get('tenant') || null : null;
    if (current === next) return false;
    if (next) await ref(key).set({ tenant: next, uid, updatedAt: clock() });
    else await ref(key).delete();
    await db.collection('users').doc(uid).set({ tenant: next }, { merge: true });
    await Promise.all(LIFT_IDS.map(async lift => {
      const best = db.collection('exerciseBests').doc(`${lift}__${key}`);
      const b = await best.get();
      if (b.exists) await best.set({ tenant: next }, { merge: true });
    }));
    return true;
  }

  async function forget(username) {
    const key = profileKey(username);
    if (key) await ref(key).delete();
  }

  // A tenant value stored on another record (a group), or null when it no
  // longer counts.
  const activeTenant = t => active(t);

  return { enabled: flag.anyEnabled, activeOf, activeMap, crossTenant, activeTenant, set, forget };
}

// Default for routers built without tenants (tests, flag off): never scopes.
const NO_TENANTS = Object.freeze({
  enabled: false,
  activeOf: async () => null,
  activeMap: async usernames => new Map((usernames || []).map(u => [profileKey(u), null]).filter(([k]) => k)),
  crossTenant: async () => false,
  activeTenant: () => null,
  set: async () => false,
  forget: async () => {},
});

module.exports = { createSocialTenants, NO_TENANTS, LIFT_IDS };
