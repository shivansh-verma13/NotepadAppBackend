import { UserModel } from "../models/user.js";
import { LooseEndMarkModel } from "../models/loose-end-mark.js";
import { NoteModel } from "../models/note.js";
import { inTransaction } from "../controllers/note-store.js";

// Everything kept outside the user document. Add each new collection to one of these.
const usable = id => UserModel.db.readyState === 1 && /^[a-f\d]{24}$/i.test(id);

// The account and everything filed under it go together, or not at all.
export function deleteAccount(filter) {
  return inTransaction(UserModel.db, async session => {
    const result = await UserModel.deleteOne(filter, { session });
    if (result.deletedCount !== 1) return false;
    await NoteModel.deleteMany({ ownerId: filter._id }, { session });
    await LooseEndMarkModel.deleteMany({ ownerId: filter._id }, { session });
    return true;
  });
}

// Usage counts hold no note text and expire by themselves, so they follow the account.
export async function removeUsageData(id) {
  if (!usable(id)) return;
  try {
    await UserModel.db.db.collection("ai_usage").deleteMany({ _id: { $regex: `^u:${id.toLowerCase()}:` } }, { timeoutMS: 3000 });
  } catch { console.warn("Some deleted-account data could not be removed"); }
}
