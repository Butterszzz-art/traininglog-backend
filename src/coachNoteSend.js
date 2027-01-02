// Sends one coach note: the thread copy, the client's inbox copy, the
// roster's last-message summary, the push and the coaching-activity touch.
// Used by POST /api/coach/clients/:clientUid/notes and by scheduled messages
// (src/scheduledMessages.js), so a scheduled message arrives exactly like one
// sent by hand. Dependencies are passed in so it can be tested without
// server.js.
//
// A client the coach set up without an account (roster status 'managed',
// src/managedClients.js) gets the note but no push: they read it once they
// connect, and their athleteDisplayName is free text, not a username.
const { isManaged } = require('./managedClients');

function createCoachNoteSender({ db, serverTimestamp, recordCoachNote, notifyCoachNote, usernameForUid, touch }) {
  // Throws { code: 'coach.not_linked' } when the client isn't on the roster.
  return async function sendCoachNote({ coachUid, clientUid, coachUsername, text }) {
    const existing = await db.collection(`coaches/${coachUid}/clients`).doc(clientUid).get();
    if (!existing.exists) {
      const e = new Error('This client is not linked to your roster.');
      e.code = 'coach.not_linked';
      throw e;
    }
    const username = coachUsername || await usernameForUid(coachUid);
    const noteRef = db.collection(`coaches/${coachUid}/clients/${clientUid}/notes`).doc();
    const note = { text, from: username, coachUsername: username, createdAt: serverTimestamp() };

    const batch = db.batch();
    batch.set(noteRef, note);
    batch.set(db.collection(`users/${clientUid}/coachNotes`).doc(noteRef.id), note);
    await batch.commit();
    await recordCoachNote({ coachUid, clientUid, text });
    if (!isManaged(existing.data())) {
      await notifyCoachNote({
        coachUsername: username, clientUsername: existing.get('athleteDisplayName') || await usernameForUid(clientUid),
      });
    }

    await touch(coachUid, [clientUid]); // coaching activity
    return { noteId: noteRef.id };
  };
}

module.exports = { createCoachNoteSender };
