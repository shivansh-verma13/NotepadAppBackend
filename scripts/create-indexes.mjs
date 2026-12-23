// Reviewed index build for new collections. Dry run unless --apply is given.
import "dotenv/config";
import { connectToDatabase, disconnectFromDatabase } from "../db/connections.js";
import { LooseEndMarkModel } from "../models/loose-end-mark.js";
import { NoteModel } from "../models/note.js";
import { ContactMessageModel } from "../models/contact-message.js";

const apply = process.argv.includes("--apply");
try {
  await connectToDatabase(process.env.MONGODB_URL);
  for (const model of [LooseEndMarkModel, NoteModel, ContactMessageModel]) {
    for (const [keys, options] of model.schema.indexes()) {
      console.log(`${apply ? "Creating" : "Would create"} ${options.name} on ${model.collection.name}: ${JSON.stringify(keys)}`);
      if (apply) await model.collection.createIndex(keys, { name: options.name, ...(options.expireAfterSeconds !== undefined && { expireAfterSeconds: options.expireAfterSeconds }) });
    }
  }
} catch {
  console.error("Index build failed; check the database address and access");
  process.exitCode = 1;
} finally {
  await disconnectFromDatabase();
}
