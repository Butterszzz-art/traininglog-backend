// Client Pro seats (PAY2-10 A): how many of a coach's clients get Pro
// included. Extra clients stay linked with "Client" access (everything the
// coach assigns, plus all Free features).
//
//   CLIENT_PRO_SEATS_COACH   seats on the Coach plan (Founding Coach is the
//                            Coach plan). Default 10.
//   Coach Business           unlimited (no such plan is sold yet; admins
//                            count as Business so their test rosters work).
'use strict';

const DEFAULT_COACH_SEATS = 10;

function coachSeats(env = process.env) {
  const n = Number.parseInt(String(env.CLIENT_PRO_SEATS_COACH || '').trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_COACH_SEATS;
}

// Seat limit for a coach tier: 'coach' | 'coachBusiness'. null = unlimited.
function seatLimitFor(tier, env = process.env) {
  if (tier === 'coachBusiness') return null;
  return coachSeats(env);
}

module.exports = { seatLimitFor, coachSeats, DEFAULT_COACH_SEATS };
