// Clients a coach sets up before they have an account.
//
// The coach creates the client by name and uses the normal coaching tools on
// them (programs, plans, nutrition, notes, records, logged workouts). Later
// the client makes their own account, enters the client's one-time connect
// code (or opens the connect link), and everything moves to that account.
//
// Storage (server-only):
//   coaches/{coachUid}/clients/{mc_…}   a roster doc like any other, with
//     { status: 'managed', athleteDisplayName: the name the coach typed,
//       email, connectCode, leadId?, createdAt }
//   users/{mc_…}/…                      what the coach sends (coachAssignment,
//     coachNotes, plans, planFiles, workouts), in the same places as for a
//     real client. The users/{mc_…} doc itself is never written, so a
//     set-up client is never counted, ranked or listed as a user.
//   clientConnectCodes/{CODE}           { coachUid, clientId, createdAt, claimedBy? }
//
// athleteDisplayName is free text here, NOT a username: never use it to
// address a notification while status is 'managed' (isManaged below).
//
// connect() can be repeated safely: the code is bound to the first account
// that uses it, copies keep their doc ids, and the old records are only
// deleted after the link is active. So a run that stops halfway is finished
// by entering the code again.
'use strict';

const crypto = require('crypto');
const { generateCode, normalizeCode, formatCode } = require('./coachCode');

const CODES = 'clientConnectCodes';
const ID_PREFIX = 'mc_';
const ID_RE = /^mc_[0-9a-f]{20}$/;
const MAX_MANAGED = 200;
const NAME_MAX = 60;
const SITE = 'https://pocketcoachcoms.org';
const COPY_CHUNK = 5; // photos are up to ~600 KB each; keep few in memory

const isManagedId = id => ID_RE.test(String(id || ''));
const isManaged = roster => !!roster && roster.status === 'managed';
const connectUrl = code => `${SITE}/invite/?client=${code}`;

const cleanName = v => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) : '');

// '' when empty, null when it isn't an email address.
function cleanEmail(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return '';
  return s.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

// Body → { fields } or { error }.
function parseClient(body, { partial = false } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const fields = {};
  if (!partial || b.name !== undefined) {
    fields.athleteDisplayName = cleanName(b.name);
    if (!fields.athleteDisplayName) return { error: 'Enter the client’s name.' };
  }
  if (!partial || b.email !== undefined) {
    fields.email = cleanEmail(b.email);
    if (fields.email === null) return { error: 'That email address doesn’t look right.' };
  }
  return { fields };
}

// What the coach's roster rows carry on top of the normal fields.
function rosterFields(data = {}) {
  if (isManaged(data)) {
    const code = data.connectCode || '';
    return { connectCode: code ? formatCode(code) : '', connectUrl: code ? connectUrl(code) : '' };
  }
  // connectedFrom lets an open dashboard see that this is the same person.
  return data.setupName ? { setupName: data.setupName, connectedFrom: data.connectedFrom || '' } : {};
}

const hasValue = v => v !== undefined && v !== null && v !== '';
const SETUP_ONLY = ['status', 'athleteDisplayName', 'email', 'connectCode', 'createdAt', 'invitedBy', 'acceptedAt', 'invitedAt'];
const MESSAGE_FIELDS = ['lastMessageAt', 'lastMessageText', 'lastMessageAuthor'];

// Pure: the client's roster doc after connecting. What the coach set up wins
// over what an existing link already had; anything they left empty is kept.
function mergeRoster(managed, existing) {
  const out = { ...(existing || {}) };
  const keepMessages = existing && String(existing.lastMessageAt || '') > String(managed.lastMessageAt || '');
  for (const [key, value] of Object.entries(managed)) {
    if (SETUP_ONLY.includes(key) || !hasValue(value)) continue;
    if (keepMessages && MESSAGE_FIELDS.includes(key)) continue;
    out[key] = value;
  }
  if (existing && existing.coachPhotoIndex && managed.coachPhotoIndex) {
    const index = { ...existing.coachPhotoIndex };
    for (const [date, ids] of Object.entries(managed.coachPhotoIndex)) index[date] = [...new Set([...(index[date] || []), ...ids])];
    out.coachPhotoIndex = index;
  }
  out.setupName = managed.athleteDisplayName || '';
  return out;
}

function createManagedClients({ db, saveWorkout, normalizeSharing, clock = () => new Date(), randomInt = crypto.randomInt }) {
  const roster = coachUid => db.collection(`coaches/${coachUid}/clients`);
  const codeRef = code => db.collection(CODES).doc(code);

  // create() fails on a taken code, so no two clients share one. A coach's
  // own code (coachCodes) is looked up first when a client types one in, so
  // those are skipped too.
  async function newCode(coachUid, clientId) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const code = generateCode(randomInt);
      if ((await db.collection('coachCodes').doc(code).get()).exists) continue;
      try {
        await codeRef(code).create({ coachUid, clientId, createdAt: clock() });
        return code;
      } catch (err) {
        if (err && (err.code === 6 || /already exists/i.test(err.message || ''))) continue;
        throw err;
      }
    }
    throw new Error('Could not find a free connect code');
  }

  // → { id, data } or { error: 'limit' }
  async function create(coachUid, coachUsername, fields, leadId = '') {
    const existing = await roster(coachUid).where('status', '==', 'managed').get();
    if (existing.docs.length >= MAX_MANAGED) return { error: 'limit' };
    const id = ID_PREFIX + crypto.randomBytes(10).toString('hex');
    const connectCode = await newCode(coachUid, id);
    const data = {
      ...fields, status: 'managed', invitedBy: coachUsername, connectCode, createdAt: clock().toISOString(),
      ...(leadId ? { leadId } : {}),
    };
    await roster(coachUid).doc(id).set(data);
    return { id, data };
  }

  async function read(coachUid, id) {
    if (!isManagedId(id)) return null;
    const snap = await roster(coachUid).doc(id).get();
    return snap.exists && isManaged(snap.data()) ? snap.data() : null;
  }

  async function update(coachUid, id, fields) {
    const data = await read(coachUid, id);
    if (!data) return null;
    await roster(coachUid).doc(id).set(fields, { merge: true });
    return { ...data, ...fields };
  }

  // A new code; the old one stops working at once.
  async function regenerate(coachUid, id) {
    const data = await read(coachUid, id);
    if (!data) return null;
    if (data.connectCode) await codeRef(data.connectCode).delete();
    const connectCode = await newCode(coachUid, id);
    await roster(coachUid).doc(id).set({ connectCode }, { merge: true });
    return { ...data, connectCode };
  }

  // Deletes everything stored for a set-up client (connected, removed by the
  // coach, or the coach closed their account). The code goes last, so a
  // connect that stops in here can still be finished with it.
  async function remove(coachUid, id) {
    if (!isManagedId(id)) return;
    const plans = await db.collection(`coaches/${coachUid}/plans`).where('clientUid', '==', id).get();
    await Promise.all(plans.docs.map(d => d.ref.delete()));
    await db.recursiveDelete(db.collection('users').doc(id));
    await db.recursiveDelete(roster(coachUid).doc(id));
    const codes = await db.collection(CODES).where('clientId', '==', id).get();
    await Promise.all(codes.docs.map(d => d.ref.delete()));
  }

  // A typed code → { code, coachUid, clientId, name } when this account may
  // use it, else null. Says nothing about why, so codes can't be probed.
  async function lookup(input, uid) {
    const code = normalizeCode(input);
    if (!code) return null;
    const snap = await codeRef(code).get();
    if (!snap.exists) return null;
    const claimedBy = snap.get('claimedBy');
    if (claimedBy && claimedBy !== uid) return null;
    const coachUid = snap.get('coachUid');
    const clientId = snap.get('clientId');
    const data = await read(coachUid, clientId);
    // Gone for everyone except the account that is finishing a connect.
    if (!data && !claimedBy) return null;
    return { code, coachUid, clientId, name: data ? data.athleteDisplayName || '' : '' };
  }

  async function copyAll(from, to, map = d => d) {
    const refs = await from.listDocuments();
    for (let i = 0; i < refs.length; i += COPY_CHUNK) {
      await Promise.all(refs.slice(i, i + COPY_CHUNK).map(async ref => {
        const snap = await ref.get();
        if (snap.exists) await to.doc(ref.id).set(map(snap.data()));
      }));
    }
  }

  // Coach-side lists that name clients by id.
  async function renameInLists(coachUid, clientId, uid) {
    const swap = ids => [...new Set(ids.map(x => (x === clientId ? uid : x)))];
    for (const name of ['groups', 'vault', 'videos', 'foods']) {
      const snap = await db.collection(`coaches/${coachUid}/${name}`).get();
      for (const d of snap.docs) {
        const ids = d.get('clientUids');
        if (Array.isArray(ids) && ids.includes(clientId)) await d.ref.set({ clientUids: swap(ids) }, { merge: true });
      }
    }
    const events = await db.collection(`coaches/${coachUid}/events`).where('clientUid', '==', clientId).get();
    for (const d of events.docs) await d.ref.set({ clientUid: uid }, { merge: true });
  }

  // One plan per client in the nutrition library: the set-up one replaces
  // whatever this account was following.
  async function moveNutritionPlans(coachUid, clientId, uid, username) {
    const col = db.collection(`coaches/${coachUid}/nutritionPlans`);
    const mine = await col.where('clientUid', '==', clientId).get();
    if (!mine.docs.length) return;
    const old = await col.where('clientUid', '==', uid).get();
    for (const d of old.docs) await d.ref.set({ clientUid: '', clientName: '', assignedAt: '', pushedAt: '' }, { merge: true });
    for (const d of mine.docs) await d.ref.set({ clientUid: uid, clientName: username }, { merge: true });
  }

  async function movePlans(coachUid, clientId, uid) {
    const forUid = p => ({ ...p, client: { ...(p.client || {}), uid } });
    const from = db.collection(`users/${clientId}/plans`);
    const to = db.collection(`users/${uid}/plans`);
    const coachPlans = db.collection(`coaches/${coachUid}/plans`);
    const published = await from.where('status', '==', 'published').get();
    if (published.docs.length) {
      const moving = new Set(published.docs.map(d => d.id));
      const current = await to.where('status', '==', 'published').get();
      for (const d of current.docs) {
        if (moving.has(d.id) || (d.get('client') || {}).coachUid !== coachUid) continue;
        await d.ref.set({ status: 'superseded' }, { merge: true });
        await coachPlans.doc(d.id).set({ status: 'superseded' }, { merge: true });
      }
    }
    await copyAll(from, to, forUid);
    await copyAll(db.collection(`users/${clientId}/planFiles`), db.collection(`users/${uid}/planFiles`));
    const drafts = await coachPlans.where('clientUid', '==', clientId).get();
    for (const d of drafts.docs) await d.ref.set({ clientUid: uid, client: { ...(d.get('client') || {}), uid } }, { merge: true });
  }

  // Workouts the coach logged count towards the client's own totals, so they
  // go through the normal save. One at a time: each updates the same user doc.
  async function moveWorkouts(clientId, uid) {
    const from = await db.collection(`users/${clientId}/workouts`).get();
    for (const d of from.docs) {
      await saveWorkout(uid, db.collection(`users/${uid}/workouts`).doc(d.id), d.data());
      await d.ref.delete();
    }
  }

  // Moves a set-up client to the account `uid` and links it to the coach.
  // → { coachUid, clientId, alreadyLinked, sharing } or { error: 'not_found' | 'own_code' }
  async function connect(input, { uid, username, coachUsernameFor }) {
    const found = await lookup(input, uid);
    if (!found) return { error: 'not_found' };
    const { code, coachUid, clientId } = found;
    if (coachUid === uid) return { error: 'own_code' };

    // Two accounts entering the same code at once: the first one gets it.
    const mine = await db.runTransaction(async tx => {
      const snap = await tx.get(codeRef(code));
      if (!snap.exists || (snap.get('claimedBy') && snap.get('claimedBy') !== uid)) return false;
      tx.set(codeRef(code), { claimedBy: uid, claimedAt: clock() }, { merge: true });
      return true;
    });
    if (!mine) return { error: 'not_found' };

    const managed = await read(coachUid, clientId);
    const coachUsername = await coachUsernameFor(coachUid);
    const clientRef = roster(coachUid).doc(uid);
    const inviteRef = db.collection(`users/${uid}/coachInvites`).doc(coachUid);
    const userSnap = await db.collection('users').doc(uid).get();
    const sharing = normalizeSharing(userSnap.exists ? userSnap.get('coachSharing') : null);
    let alreadyLinked = false;

    if (managed) {
      await movePlans(coachUid, clientId, uid);
      await copyAll(db.collection(`users/${clientId}/coachNotes`), db.collection(`users/${uid}/coachNotes`));
      await moveWorkouts(clientId, uid);
      for (const sub of ['notes', 'checkInRecords', 'checkInPhotos']) {
        await copyAll(roster(coachUid).doc(clientId).collection(sub), clientRef.collection(sub));
      }
      await moveNutritionPlans(coachUid, clientId, uid, username);
      await renameInLists(coachUid, clientId, uid);

      const assignmentRef = db.collection(`users/${uid}/coachAssignment`).doc(coachUid);
      const [assigned, before, existing] = await Promise.all([
        db.collection(`users/${clientId}/coachAssignment`).doc(coachUid).get(), assignmentRef.get(), clientRef.get(),
      ]);
      alreadyLinked = existing.exists && existing.get('status') === 'active';
      const now = clock();
      const batch = db.batch();
      // Whole docs, not merges: a merge would mix the days of two macro plans.
      if (assigned.exists) batch.set(assignmentRef, { ...(before.exists ? before.data() : {}), ...assigned.data() });
      batch.set(clientRef, {
        ...mergeRoster(managed, existing.exists ? existing.data() : null),
        athleteDisplayName: username,
        connectedFrom: clientId,
        email: (userSnap.exists && userSnap.get('email')) || managed.email || '',
        status: 'active',
        invitedBy: 'connect_code',
        invitedAt: (existing.exists && existing.get('invitedAt')) || now,
        acceptedAt: (alreadyLinked && existing.get('acceptedAt')) || now,
        sharing,
      });
      batch.set(inviteRef, { coachUsername, status: 'active', invitedAt: now, acceptedAt: now, via: 'connect_code' }, { merge: true });
      await batch.commit();
    } else {
      // Nothing left to move: either an earlier run linked this account and
      // only the code is left over, or the coach removed the client.
      const linked = await clientRef.get();
      if (!linked.exists || linked.get('status') !== 'active') return { error: 'not_found' };
      alreadyLinked = true;
    }

    await remove(coachUid, clientId); // the set-up record, and the code with it
    return { coachUid, coachUsername, clientId, alreadyLinked, sharing };
  }

  return { create, read, update, regenerate, remove, lookup, connect };
}

module.exports = {
  createManagedClients, parseClient, rosterFields, mergeRoster, isManaged, isManagedId, connectUrl, CODES, MAX_MANAGED,
};
