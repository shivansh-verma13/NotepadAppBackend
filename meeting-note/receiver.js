import {createHash} from 'node:crypto';
const ref = /^[a-zA-Z0-9_-]{1,100}$/;
export function createMeetingNoteReceiver({authorize, createOnce, notesOrigin}) {
  const origin = new URL(notesOrigin);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('INVALID_NOTES_ORIGIN');
  return async function createMeetingNote(payload, transport) {
    const actor = await authorize(transport, payload);
    if (!actor?.ownerId || actor.scope !== 'notes:meeting:create') throw new Error('AUTH_REQUIRED');
    const {proposalId,title,body,sources} = payload ?? {};
    if (typeof proposalId !== 'string' || proposalId.length < 8 || !ref.test(proposalId) || transport.idempotencyKey !== 'meeting-note:v1:'+proposalId ||
        typeof title !== 'string' || !title.trim() || title.length > 120 || typeof body !== 'string' || !body.trim() || body.length > 16000 ||
        !Array.isArray(sources) || sources.length > 50 || !sources.every(s => s && typeof s.meetingId === 'string' && ref.test(s.meetingId) && typeof s.segmentId === 'string' && ref.test(s.segmentId))) throw new Error('INVALID_PAYLOAD');
    const draft = {title:title.trim(), body, sources:sources.map(({meetingId,segmentId})=>({meetingId,segmentId}))};
    const digest = createHash('sha256').update(JSON.stringify(draft)).digest('hex');
    // Adapter contract: insert the note and retain its receipt atomically per owner/key.
    // Same digest returns original id; changed digest conflicts; deletion must not reset the receipt.
    const note = await createOnce({ownerId:actor.ownerId,key:transport.idempotencyKey,digest,draft});
    if (typeof note?.id !== 'string' || !ref.test(note.id)) throw new Error('INVALID_NOTE_ID');
    const url = new URL('/notes', origin);
    url.searchParams.set('note',note.id);
    return {noteId:note.id,url:url.href};
  };
}
