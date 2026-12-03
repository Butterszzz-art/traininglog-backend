// Client Pro: clients linked to a coach on an active Coach plan get Pro
// included ("coach_client" entitlement, see src/entitlements.js).
//
// Access lasts while there is real coaching:
//   - granted when the client ACCEPTS the invite (never on a pending invite)
//   - revoked when the link ends (coach removes / client leaves), when the
//     coach's Coach plan ends, or after 30 days without coach activity for
//     that client
//   - granted again automatically when the reason goes away (the coach acts
//     again, or their plan comes back)
// Data always stays with the client; only the entitlement changes.
//
// State is derived: sync(clientUid) looks at every coach link and writes one
// entitlement doc per coach, users/{clientUid}/entitlements/coach_client_{coachUid}:
//   { plan: 'pro', source: 'coach_client', ref: coachUid, expiresAt: null,
//     status, coachUsername, grantedAt, revokedAt, revokedReason, regrantedAt }
// It also writes clientPro ('active' | 'paused_inactive' | 'off') on the
// coach's roster doc so the dashboard can show a badge.
//
// "Coach activity" = lastCoachActivityAt on coaches/{coachUid}/clients/{clientUid},
// set by touch() when the coach assigns/edits a program or nutrition, sends a
// note, publishes a plan or sends a video to that client. acceptedAt counts
// as the first activity.
//
// Seats (PAY2-10 A): a coach has a limited number of Client Pro seats
// (src/config/clientProSeats.js; 10 on Coach, unlimited on Coach Business).
// The coach's choice is clientProSeat on the roster doc:
//   true   holds a seat → Pro (subject to the rules above)
//   false  no seat → "Client" access: still linked, gets everything the coach
//          assigns plus all Free features, no Pro AI. clientProSeatReason says
//          why: 'seat_limit' (roster was full) or 'coach_revoked'.
//   unset  not decided yet: decided on the next sync, a seat if one is free.
// A freed seat is never handed to someone automatically; the coach chooses.
// A client who pays for their own Pro (clientOwnPro, kept current by sync)
// doesn't use a seat. `used` is always counted from the roster docs.
const { toDate, isActive, legacyEntitlement, OWN_PAID_SOURCES } = require('./entitlements');
const { seatLimitFor } = require('./config/clientProSeats');

const INACTIVITY_DAYS = 30;
const DAY_MS = 86400000;
const docId = coachUid => `coach_client_${coachUid}`;

// Pure: may this client have Pro from this coach right now?
// hasSeat: true (holds a seat), or the reason they don't ('seat_limit',
// 'coach_revoked', 'no_seat'). Defaults to true for callers without seats.
function evaluate({ link, coachHasCoachPlan, hasSeat = true, now }) {
  if (!link || link.status !== 'active') return { eligible: false, reason: 'unlinked' };
  if (!coachHasCoachPlan) return { eligible: false, reason: 'coach_plan_lapsed' };
  if (hasSeat !== true) return { eligible: false, reason: typeof hasSeat === 'string' ? hasSeat : 'no_seat' };
  const times = [toDate(link.lastCoachActivityAt), toDate(link.acceptedAt)].filter(Boolean);
  const last = times.length ? new Date(Math.max(...times.map(t => t.getTime()))) : null;
  if (!last || now.getTime() - last.getTime() > INACTIVITY_DAYS * DAY_MS) {
    return { eligible: false, reason: 'inactive' };
  }
  return { eligible: true, reason: null };
}

const NO_SEAT_REASONS = new Set(['seat_limit', 'coach_revoked', 'no_seat']);

// Roster badge: 'active' (Pro from coach), 'own_pro' (pays for Pro
// themselves), 'client' (linked, no seat), 'paused_inactive', 'off'.
function rosterBadge(verdict, ownPro = false) {
  if (verdict.eligible) return 'active';
  if (ownPro && verdict.reason !== 'unlinked') return 'own_pro';
  if (verdict.reason === 'inactive') return 'paused_inactive';
  return NO_SEAT_REASONS.has(verdict.reason) ? 'client' : 'off';
}

// Pure: does the client hold Pro (or Coach) they pay for themselves?
function hasOwnPaidPro(entitlements, userDoc, now) {
  const legacy = legacyEntitlement(userDoc);
  return [...(entitlements || []), ...(legacy ? [legacy] : [])]
    .some(e => OWN_PAID_SOURCES.has(e.source) && isActive(e, now));
}

// Pure: seats in use on a roster. A seat is used by an active link the coach
// gave a seat to, unless that client pays for Pro themselves.
function countSeats(links, excludeClientUid = null) {
  return (links || []).filter(l => l && l.id !== excludeClientUid && l.status === 'active'
    && l.clientProSeat === true && l.clientOwnPro !== true).length;
}

function createClientPro({
  db, coachHasCoachPlan, seatLimit = async () => seatLimitFor('coach'), clock = () => new Date(), log = console,
}) {
  const ents = uid => db.collection('users').doc(uid).collection('entitlements');
  const linkRef = (coachUid, clientUid) => db.collection(`coaches/${coachUid}/clients`).doc(clientUid);

  // { used, limit } for a coach (limit null = unlimited), counted from the
  // roster. Without `exclude` the result is also stored on coaches/{coachUid}
  // as clientProSeats, for reading elsewhere; the count stays authoritative.
  async function seats(coachUid, exclude = null) {
    const [snap, limit] = await Promise.all([
      db.collection(`coaches/${coachUid}/clients`).get(),
      seatLimit(coachUid),
    ]);
    const used = countSeats(snap.docs.map(d => ({ id: d.id, ...d.data() })), exclude);
    const out = { used, limit: limit == null ? null : limit };
    if (!exclude) {
      db.collection('coaches').doc(coachUid).set({ clientProSeats: { ...out, updatedAt: clock() } }, { merge: true })
        .catch(err => log.warn('[clientPro] seat count write failed:', err.message));
    }
    return out;
  }

  const hasRoom = ({ used, limit }) => limit == null || used < limit;

  // Settles the seat for one active link and returns true or the reason
  // there is no seat. Writes clientProSeat when a decision is made.
  async function settleSeat(coachUid, clientUid, link, ownPro) {
    if (link.clientOwnPro !== ownPro) {
      await linkRef(coachUid, clientUid).set({ clientOwnPro: ownPro }, { merge: true })
        .catch(err => log.warn('[clientPro] own-plan flag write failed:', err.message));
    }
    let seat = link.clientProSeat;
    let reason = link.clientProSeatReason || null;
    if (seat === undefined || seat === null) {
      if (ownPro) return 'no_seat'; // decided once they stop paying themselves
      seat = hasRoom(await seats(coachUid, clientUid));
      reason = seat ? null : 'seat_limit';
      await linkRef(coachUid, clientUid).set({ clientProSeat: seat, clientProSeatReason: reason }, { merge: true });
    } else if (seat === true && !ownPro && link.clientOwnPro === true) {
      // Was paying for Pro themselves, so didn't use a seat. Now they would.
      if (!hasRoom(await seats(coachUid, clientUid))) {
        seat = false;
        reason = 'seat_limit';
        await linkRef(coachUid, clientUid).set({ clientProSeat: false, clientProSeatReason: reason }, { merge: true });
      }
    }
    return seat === true ? true : (reason || 'no_seat');
  }

  // Re-evaluates every coach link for one client and writes the result.
  // Returns the summary GET /api/user/plan sends (see summarize()).
  async function sync(clientUid) {
    const now = clock();
    const [invitesSnap, entsSnap, userSnap] = await Promise.all([
      db.collection(`users/${clientUid}/coachInvites`).get(),
      ents(clientUid).get(),
      db.collection('users').doc(clientUid).get(),
    ]);
    const existing = {};
    for (const d of entsSnap.docs) {
      const data = d.data();
      if (data.source === 'coach_client' && data.ref) existing[data.ref] = data;
    }
    const ownPro = hasOwnPaidPro(entsSnap.docs.map(d => ({ id: d.id, ...d.data() })),
      userSnap.exists ? userSnap.data() : {}, now);
    const invites = {};
    for (const d of invitesSnap.docs) invites[d.id] = d.data();
    const coachUids = new Set([...Object.keys(existing), ...Object.keys(invites).filter(id => invites[id].status === 'active')]);

    const results = [];
    for (const coachUid of coachUids) {
      const linkSnap = await linkRef(coachUid, clientUid).get();
      const link = linkSnap.exists ? linkSnap.data() : null;
      const hasPlan = link && link.status === 'active' ? await coachHasCoachPlan(coachUid) : false;
      const hasSeat = link && link.status === 'active' && hasPlan
        ? await settleSeat(coachUid, clientUid, link, ownPro) : true;
      const verdict = evaluate({ link, coachHasCoachPlan: hasPlan, hasSeat, now });
      const prev = existing[coachUid] || null;
      const coachUsername = (invites[coachUid] && invites[coachUid].coachUsername) || (prev && prev.coachUsername) || '';

      let next = null;
      if (verdict.eligible) {
        if (!prev || prev.status !== 'active') {
          next = {
            plan: 'pro', source: 'coach_client', ref: coachUid, expiresAt: null, status: 'active',
            coachUsername,
            startsAt: (prev && prev.startsAt) || now,
            createdAt: (prev && prev.createdAt) || now,
            grantedAt: (prev && prev.grantedAt) || now,
            regrantedAt: prev ? now : null,
            revokedAt: null, revokedReason: null,
          };
        }
      } else if (prev && (prev.status !== 'revoked' || prev.revokedReason !== verdict.reason)) {
        next = { status: 'revoked', revokedAt: now, revokedReason: verdict.reason };
      }
      if (next) await ents(clientUid).doc(docId(coachUid)).set(next, { merge: true });

      if (link) {
        const badge = rosterBadge(verdict, ownPro);
        if (link.clientPro !== badge) {
          await linkRef(coachUid, clientUid).set({ clientPro: badge }, { merge: true })
            .catch(err => log.warn('[clientPro] roster badge write failed:', err.message));
        }
      }
      results.push({ coachUid, coachUsername, ...(prev || {}), ...(next || {}) });
    }
    return summarize(results.filter(r => r.status));
  }

  // The active grant if any, else the most recent revocation.
  function summarize(entries) {
    const pick = entries.find(e => e.status === 'active')
      || entries.slice().sort((a, b) => (toDate(b.revokedAt) || 0) - (toDate(a.revokedAt) || 0))[0];
    if (!pick) return null;
    const iso = v => { const d = toDate(v); return d ? d.toISOString() : null; };
    return {
      active: pick.status === 'active',
      coachUid: pick.coachUid || pick.ref,
      coachName: pick.coachUsername || '',
      grantedAt: iso(pick.grantedAt),
      regrantedAt: iso(pick.regrantedAt),
      revokedAt: pick.status === 'active' ? null : iso(pick.revokedAt),
      revokedReason: pick.status === 'active' ? null : pick.revokedReason || null,
    };
  }

  // Coach did something for these clients: record it and re-sync them.
  async function touch(coachUid, clientUids) {
    const now = clock();
    for (const clientUid of new Set(clientUids || [])) {
      if (!clientUid) continue;
      try {
        const ref = linkRef(coachUid, clientUid);
        const snap = await ref.get();
        if (!snap.exists) continue;
        await ref.set({ lastCoachActivityAt: now }, { merge: true });
        await sync(clientUid);
      } catch (err) {
        log.warn(`[clientPro] touch ${coachUid}→${clientUid} failed:`, err.message);
      }
    }
  }

  // The coach's own plan changed: re-sync every client on their roster.
  async function syncRoster(coachUid) {
    const snap = await db.collection(`coaches/${coachUid}/clients`).get();
    for (const d of snap.docs) {
      try { await sync(d.id); } catch (err) { log.warn(`[clientPro] roster sync ${d.id} failed:`, err.message); }
    }
  }

  // The coach gives (enabled) or takes back a seat. Returns
  //   { granted: true, seats }                        seat given
  //   { granted: false, reason: 'seat_limit', seats } roster full; the client
  //                                                   stays linked as Client
  //   { granted: false, reason: 'coach_revoked', seats }
  //   { granted: false, reason: 'not_linked' }
  // Taking a seat back frees it at once.
  async function setSeat(coachUid, clientUid, enabled) {
    const snap = await linkRef(coachUid, clientUid).get();
    const link = snap.exists ? snap.data() : null;
    if (!link || link.status !== 'active') return { granted: false, reason: 'not_linked' };
    if (enabled) {
      if (link.clientProSeat !== true) {
        // A client paying for their own Pro doesn't use a seat.
        if (link.clientOwnPro !== true && !hasRoom(await seats(coachUid, clientUid))) {
          if (link.clientProSeat !== false) {
            await linkRef(coachUid, clientUid).set({ clientProSeat: false, clientProSeatReason: 'seat_limit' }, { merge: true });
          }
          return { granted: false, reason: 'seat_limit', seats: await seats(coachUid) };
        }
        await linkRef(coachUid, clientUid).set({ clientProSeat: true, clientProSeatReason: null }, { merge: true });
      }
      await sync(clientUid);
      return { granted: true, seats: await seats(coachUid) };
    }
    await linkRef(coachUid, clientUid).set({ clientProSeat: false, clientProSeatReason: 'coach_revoked' }, { merge: true });
    await sync(clientUid);
    return { granted: false, reason: 'coach_revoked', seats: await seats(coachUid) };
  }

  return { sync, touch, syncRoster, seats, setSeat };
}

module.exports = {
  createClientPro, evaluate, rosterBadge, hasOwnPaidPro, countSeats, INACTIVITY_DAYS,
};
