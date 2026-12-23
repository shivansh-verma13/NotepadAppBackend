import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { encodeFormatting } from "../utils/note-formatting.js";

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

export function createNoteControllers(model, now = Date.now, { removeMarks = async () => {} } = {}) {
  const action = operation => async (req, res) => {
    const owner = res.locals.jwtData?.id;
    if (typeof owner !== "string" || !objectId.test(owner)) return res.status(401).json({message:"Authentication required"});
    try { return await operation(req, res, owner); }
    catch { return res.status(500).json({message:"Unable to save notes. Please retry."}); }
  };
  const options = {new:true,runValidators:true,projection:{notes:1}};
  const validRevision = value => value === undefined || (Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER);
  const noteFilter = (owner, noteID, revision) => revision === undefined
    ? {_id:owner,"notes._id":noteID}
    : {_id:owner,notes:{$elemMatch:{_id:noteID,...(revision === 0
      ? {$or:[{revision:0},{revision:{$exists:false}}]}
      : {revision})}}};
  // Newer clients ask for only the note that changed; older ones get the whole list.
  const validReply = value => value === undefined || value === "note";
  const invalidReply = res => res.status(400).json({message:"Unknown reply type"});
  const only = noteID => ({...options,projection:{notes:{$elemMatch:{_id:noteID}}}});
  const oneNote = (user, noteID) => user.notes?.find(note => String(note._id) === String(noteID));
  const missingOrConflict = async (res,owner,noteID,revision) => {
    if (revision !== undefined && await model.exists({_id:owner,"notes._id":noteID})) {
      return res.status(409).json({code:"NOTE_CONFLICT",message:"This note changed in another session. Copy your draft before reloading your notes."});
    }
    return res.status(404).json({message:"Note not found"});
  };
  return {
    getUserNotes: action(async (_req,res,owner) => {
      const user = await model.findById(owner,{notes:1});
      return user ? res.status(200).json({message:"OK",userNotes:user.notes}) : res.status(401).json({message:"Authentication required"});
    }),
    getUserNote: action(async (req,res,owner) => {
      const {noteID} = req.params;
      const user = objectId.test(noteID) ? await model.findOne({_id:owner,"notes._id":noteID},{notes:{$elemMatch:{_id:noteID}}}) : null;
      return user?.notes?.length ? res.status(200).json({note:user.notes[0]}) : res.status(404).json({message:"Note not found"});
    }),
    createUserNote: action(async (req,res,owner) => {
      const {title,content,createKey,formatting,reply} = req.body ?? {};
      if (!validReply(reply)) return invalidReply(res);
      if (!validText(title,120) || !validText(content,20000)) return res.status(400).json({message:"Enter a title (1–120 characters) and content (1–20,000 characters)."});
      const formattingData = encodeFormatting(formatting, content);
      if (formattingData === null) return invalidFormatting(res);
      const filter = {_id:owner,$expr:{$lt:[{$size:{$ifNull:["$notes",[]]}},200]}};
      const push = {notes:{title:title.trim(),content,...(formattingData && {formattingData})}};
      let receipt;
      // The server picks the ID so that a retry can be answered with the same note.
      const newId = (reply === "note" || createKey !== undefined) ? new Types.ObjectId() : undefined;
      if (newId) push.notes._id = newId;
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
        filter["noteCreates.key"] = {$ne:createKey};
        filter.$expr = {$and:[filter.$expr,{$lt:[{$size:{$ifNull:["$noteCreates",[]]}},1000]}]};
        push.noteCreates = receipt;
      }
      const user = await model.findOneAndUpdate(filter,{$push:push},reply ? only(newId) : options);
      if (!user && receipt) {
        const current = await model.findById(owner,{notes:1,noteCreates:1});
        if (!current) return res.status(401).json({message:"Authentication required"});
        const previous = current.noteCreates?.find(item => item.key === createKey);
        if (previous) {
          if (previous.hash !== receipt.hash) return res.status(409).json({message:"This create retry key was already used for a different draft."});
          if (!reply) return res.status(201).json({message:"Created a Note",notes:current.notes});
          const original = previous.noteId && oneNote(current, previous.noteId);
          return original ? res.status(201).json({note:original})
            : res.status(409).json({code:"NOTE_ALREADY_CREATED",message:"This note was already created. Reload your notes to check it."});
        }
        if (current.noteCreates?.length >= 1000) return res.status(429).json({message:"Create retry capacity reached. Wait for older requests to expire before adding another note."});
      }
      if (!user) return res.status(409).json({message:"Unable to add a note. Your account may have reached the 200-note limit."});
      return res.status(201).json(reply ? {note:oneNote(user,newId)} : {message:"Created a Note",notes:user.notes});
    }),
    updateUserNote: action(async (req,res,owner) => {
      const {noteID,content,expectedRevision,formatting,reply} = req.body ?? {};
      if (!validReply(reply)) return invalidReply(res);
      if (typeof noteID !== "string" || !objectId.test(noteID) || !validText(content,20000) || !validRevision(expectedRevision)) return res.status(400).json({message:"Provide a valid note, revision and content (1–20,000 characters)."});
      const formattingData = encodeFormatting(formatting, content);
      if (formattingData === null) return invalidFormatting(res);
      const filter = noteFilter(owner,noteID,expectedRevision);
      const updateOptions = reply ? only(noteID) : options;
      // Older clients omit formatting. Keep it only if the existing text is unchanged.
      const user = formattingData === undefined
        ? await model.findOneAndUpdate(filter, legacyContentUpdate(noteID, content), {...updateOptions, updatePipeline:true})
        : await model.findOneAndUpdate(filter, {
          $set: {"notes.$.content":content,...(formattingData && {"notes.$.formattingData":formattingData})},
          ...(!formattingData && {$unset:{"notes.$.formattingData":1}}),
          $inc: {"notes.$.revision":1},
        }, updateOptions);
      return user ? res.status(200).json(reply ? {note:oneNote(user,noteID)} : {message:"OK",notes:user.notes}) : await missingOrConflict(res,owner,noteID,expectedRevision);
    }),
    deleteNote: action(async (req,res,owner) => {
      const noteID = req.params.noteID;
      const {expectedRevision,reply} = req.body ?? {};
      if (!validReply(reply)) return invalidReply(res);
      if (typeof noteID !== "string" || !objectId.test(noteID) || !validRevision(expectedRevision)) return res.status(400).json({message:"Provide a valid note and revision"});
      const user = await model.findOneAndUpdate(noteFilter(owner,noteID,expectedRevision),{$pull:{notes:{_id:noteID}}},reply ? {...options,projection:{_id:1}} : options);
      if (!user) return await missingOrConflict(res,owner,noteID,expectedRevision);
      // The note is already gone; a failed tidy-up must not report the delete as failed.
      try { await removeMarks(owner,noteID); } catch { console.warn("Loose end marks could not be removed"); }
      return res.status(200).json(reply ? {deleted:noteID} : {message:"OK",userNotes:user.notes});
    }),
  };
}
