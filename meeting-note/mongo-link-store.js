/** Durable link storage: one active Notes owner per verified VideoMeet subject. */
export function createMongoMeetingLinkStore(collection) {
  if (!collection?.findOne || !collection?.replaceOne || !collection?.deleteOne) {
    throw new TypeError("MISSING_MEETING_LINK_COLLECTION");
  }
  return {
    async get(subject) {
      const found = await collection.findOne({_id: subject});
      return found ? {subject: found._id, ownerId: found.ownerId, linkId: found.linkId} : null;
    },
    async replace({subject,ownerId,linkId}) {
      await collection.replaceOne({_id: subject}, {_id: subject,ownerId,linkId}, {upsert:true});
    },
    async revokeIfOwned(subject,ownerId) {
      const result=await collection.deleteOne({_id:subject,ownerId});
      return result.deletedCount===1;
    },
  };
}
