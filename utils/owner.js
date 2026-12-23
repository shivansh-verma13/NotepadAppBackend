import { UserModel } from "../models/user.js";

/**
 * The one account that may read contact messages. An ID is preferred; a username is
 * looked up once at start, so it only ever names an account that already existed.
 */
export async function findOwnerId(env = process.env, users = UserModel) {
  const id = (env.NOTES_OWNER_ID || env.NOTES_AI_OWNER_ID)?.toLowerCase();
  if (id) return /^[a-f0-9]{24}$/.test(id) ? id : undefined;
  const username = (env.NOTES_OWNER_USERNAME || env.NOTES_AI_OWNER_USERNAME)?.trim();
  if (!username || username.length > 100) return undefined;
  try {
    const matches = await users.find({ username }, { _id: 1 }).limit(2).maxTimeMS(3000).lean();
    return matches.length === 1 ? String(matches[0]._id) : undefined;
  } catch {
    console.warn("The owner account could not be found");
    return undefined;
  }
}

export const isOwner = (req, id) => Boolean(req.app?.locals?.ownerId) && String(id).toLowerCase() === req.app.locals.ownerId;
