import { UserModel } from "../models/user.js";
import { LooseEndMarkModel } from "../models/loose-end-mark.js";

// Everything kept outside the user document. Add each new collection to one of these.
const usable = id => UserModel.db.readyState === 1 && /^[a-f\d]{24}$/i.test(id);

// Note data goes first: if this fails the account stays, so deleting can be retried.
export async function removeNoteData(id) {
  if (usable(id)) await LooseEndMarkModel.deleteMany({ ownerId: id });
}

// Usage counts hold no note text and expire by themselves, so they follow the account.
export async function removeUsageData(id) {
  if (!usable(id)) return;
  try {
    await UserModel.db.db.collection("ai_usage").deleteMany({ _id: { $regex: `^u:${id.toLowerCase()}:` } }, { timeoutMS: 3000 });
  } catch { console.warn("Some deleted-account data could not be removed"); }
}
