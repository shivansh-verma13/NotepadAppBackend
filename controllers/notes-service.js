import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { encodeFormatting } from "../utils/note-formatting.js";
import { createNoteStore, DEFAULT_MAX_LIBRARY_CHARS, textLength } from "./note-store.js";

const objectId = /^[a-f\d]{24}$/i;
const createKeyPattern = /^(\d{13})\.([a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12})$/i;
const retryWindow = 24 * 60 * 60 * 1000;
const validText = (v, limit) => typeof v === "string" && v.trim().length > 0 && v.length <= limit;
const invalidFormatting = res => res.status(400).json({message:"Provide valid note formatting ranges."});

function legacyContentUpdate(noteID, content) {
  const text = { $literal: content };
  return [{
    $set: {
      notes: {
        $map: {
          input: "$notes",
          as: "note",
          in: {
            $cond: [{ $eq: ["$$note._id", new Types.ObjectId(noteID)] }, {
              $mergeObjects: [
                { $cond: [{ $eq: ["$$note.content", text] },
                  "$$note", { $unsetField: { field: "formattingData", input: "$$note" } }] },
                { content: text, revision: { $add: [{ $ifNull: ["$$note.revision", 0] }, 1] } },
              ],
            }, "$$note"],
          },
        },
      },
    },
  }];
}

export function createNoteControllers(model, now = Date.now, { removeMarks = async () => {}, noteModel } = {}) {
  const store = createNoteStore(model, noteModel);
  const maxLibrary = req => req.app?.locals?.maxLibraryChars ?? DEFAULT_MAX_LIBRARY_CHARS;
  const libraryFull = (res, max) => res.status(409).json({code:"LIBRARY_FULL",message:`Your library is full (${max.toLocaleString("en-US")} characters). Shorten or delete a note first.`});
  const action = operation => async (req, res) => {
    const owner = res.locals.jwtData?.id;
    if (typeof owner !== "string" || !objectId.test(owner)) return res.status(401).json({message:"Authentication required"});
    try { return await operation(req, res, owner); }
    catch { return res.status(500).json({message:"Unable to save notes. Please retry."}); }
  };
  const validRevision = value => value === undefined || (Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER);
  // Newer clients ask for only the note that changed; older ones get the whole list.
  const validReply = value => value === undefined || value === "note";
  const invalidReply = res => res.status(400).json({message:"Unknown reply type"});
  const oneNote = (user, noteID) => user.notes?.find(note => String(note._id) === String(noteID));
  const conflict = res => res.status(409).json({code:"NOTE_CONFLICT",message:"This note changed in another session. Copy your draft before reloading your notes."});
  return {
    getUserNotes: action(async (_req,res,owner) => {
      const notes = await store.list(owner);
      return notes ? res.status(200).json({message:"OK",userNotes:notes}) : res.status(401).json({message:"Authentication required"});
    }),
    getUserNote: action(async (req,res,owner) => {
      const {noteID} = req.params;
      const note = objectId.test(noteID) ? await store.get(owner,noteID) : null;
      return note ? res.status(200).json({note}) : res.status(404).json({message:"Note not found"});
    }),
    createUserNote: action(async (req,res,owner) => {
      const {title,content,createKey,formatting,reply} = req.body ?? {};
      if (!validReply(reply)) return invalidReply(res);
      if (!validText(title,120) || !validText(content,20000)) return res.status(400).json({message:"Enter a title (1–120 characters) and content (1–20,000 characters)."});
      const formattingData = encodeFormatting(formatting, content);
      if (formattingData === null) return invalidFormatting(res);
      const note = {title:title.trim(),content,...(formattingData && {formattingData})};
      const maxChars = maxLibrary(req);
      let receipt;
      // The server picks the ID so that a retry can be answered with the same note.
      const newId = (reply === "note" || createKey !== undefined) ? new Types.ObjectId() : undefined;
      if (newId) note._id = newId;
      if (createKey !== undefined) {
        const match = typeof createKey === "string" && createKeyPattern.exec(createKey);
        if (!match) return res.status(400).json({message:"Invalid create retry key."});
        const issuedAt = Number(match[1]);
        const time = now();
        if (issuedAt <= time - retryWindow || issuedAt > time + 60000) return res.status(400).json({code:"CREATE_RETRY_EXPIRED",message:"Create retry window expired or clock is incorrect. Check your library before starting a new note."});
        const draft = [title.trim(),content];
        if (formattingData) draft.push(formattingData);
        receipt = {key:createKey,issuedAt,hash:createHash("sha256").update(JSON.stringify(draft)).digest("hex"),noteId:newId};
        // Never evict an accepted, still-retryable key, including after note deletion.
        await model.updateOne({_id:owner},{$pull:{noteCreates:{issuedAt:{$lte:time-retryWindow}}}});
      }
      const user = await store.create(owner,{note,receipt,single:Boolean(reply),maxChars});
      if (!user) {
        const current = await store.state(owner);
        if (!current) return res.status(401).json({message:"Authentication required"});
        const previous = receipt && current.noteCreates?.find(item => item.key === createKey);
        if (previous) {
          if (previous.hash !== receipt.hash) return res.status(409).json({message:"This create retry key was already used for a different draft."});
          if (!reply) return res.status(201).json({message:"Created a Note",notes:current.notes});
          const original = previous.noteId && oneNote(current, previous.noteId);
          return original ? res.status(201).json({note:original})
            : res.status(409).json({code:"NOTE_ALREADY_CREATED",message:"This note was already created. Reload your notes to check it."});
        }
        if (receipt && current.noteCreates?.length >= 1000) return res.status(429).json({message:"Create retry capacity reached. Wait for older requests to expire before adding another note."});
        const used = current.notes.reduce((total, item) => total + textLength(item.content), 0);
        if (current.notes.length < 200 && used + textLength(content) > maxChars) return libraryFull(res,maxChars);
        return res.status(409).json({message:"Unable to add a note. Your account may have reached the 200-note limit."});
      }
      return res.status(201).json(reply ? {note:oneNote(user,newId)} : {message:"Created a Note",notes:user.notes});
    }),
    updateUserNote: action(async (req,res,owner) => {
      const {noteID,content,expectedRevision,formatting,reply} = req.body ?? {};
      if (!validReply(reply)) return invalidReply(res);
      if (typeof noteID !== "string" || !objectId.test(noteID) || !validText(content,20000) || !validRevision(expectedRevision)) return res.status(400).json({message:"Provide a valid note, revision and content (1–20,000 characters)."});
      const formattingData = encodeFormatting(formatting, content);
      if (formattingData === null) return invalidFormatting(res);
      const maxChars = maxLibrary(req);
      const user = await store.update(owner,{noteID,content,formattingData,expectedRevision,single:Boolean(reply),maxChars,legacyUpdate:legacyContentUpdate});
      if (user) return res.status(200).json(reply ? {note:oneNote(user,noteID)} : {message:"OK",notes:user.notes});
      // Nothing changed: the note is gone, was changed elsewhere, or would not fit.
      const current = await store.get(owner,noteID);
      if (!current) return res.status(404).json({message:"Note not found"});
      if (expectedRevision !== undefined && (current.revision ?? 0) !== expectedRevision) return conflict(res);
      return libraryFull(res,maxChars);
    }),
    deleteNote: action(async (req,res,owner) => {
      const noteID = req.params.noteID;
      const {expectedRevision,reply} = req.body ?? {};
      if (!validReply(reply)) return invalidReply(res);
      if (typeof noteID !== "string" || !objectId.test(noteID) || !validRevision(expectedRevision)) return res.status(400).json({message:"Provide a valid note and revision"});
      const user = await store.remove(owner,{noteID,expectedRevision,single:Boolean(reply)});
      if (!user) {
        if (expectedRevision !== undefined && await store.has(owner,noteID)) return conflict(res);
        return res.status(404).json({message:"Note not found"});
      }
      // The note is already gone; a failed tidy-up must not report the delete as failed.
      try { await removeMarks(owner,noteID); } catch { console.warn("Loose end marks could not be removed"); }
      return res.status(200).json(reply ? {deleted:noteID} : {message:"OK",userNotes:user.notes});
    }),
  };
}
