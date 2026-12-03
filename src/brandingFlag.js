// Feature flag for per-coach branding (docs/coach-branding.md).
//
// COACH_BRANDING_COACHES is an allow-list of coach uids, comma-separated.
// "*" turns branding on for every coach on the Coach plan. Empty or unset
// (the default) turns it off everywhere: the brand routes answer 404,
// GET /api/user/plan leaves out the `brand` key, and social scoping is
// skipped, so the server behaves exactly as it did before branding existed.
//
// Emptying the list is the kill switch: tenant tags already written stay in
// Firestore but are ignored, because every check goes through enabledFor().

function parseList(value) {
  return String(value || '').split(',').map(s => s.trim()).filter(Boolean);
}

function createBrandingFlag(value) {
  const list = parseList(value);
  const all = list.includes('*');
  const uids = new Set(list.filter(s => s !== '*'));
  const anyEnabled = all || uids.size > 0;
  return {
    anyEnabled,
    enabledFor(coachUid) {
      if (!anyEnabled || !coachUid) return false;
      return all || uids.has(String(coachUid));
    },
  };
}

const BRANDING_OFF = createBrandingFlag('');

module.exports = { createBrandingFlag, parseList, BRANDING_OFF };
