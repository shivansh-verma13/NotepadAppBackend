// Reviewed index build for new collections. Dry run unless --apply is given.
import "dotenv/config";
import { connectToDatabase, disconnectFromDatabase } from "../db/connections.js";
import { LooseEndMarkModel } from "../models/loose-end-mark.js";

const apply = process.argv.includes("--apply");
try {
  await connectToDatabase(process.env.MONGODB_URL);
  for (const [keys, options] of LooseEndMarkModel.schema.indexes()) {
    console.log(`${apply ? "Creating" : "Would create"} ${options.name} on ${LooseEndMarkModel.collection.name}: ${JSON.stringify(keys)}`);
    if (apply) await LooseEndMarkModel.collection.createIndex(keys, { name: options.name });
  }
} catch {
  console.error("Index build failed; check the database address and access");
  process.exitCode = 1;
} finally {
  await disconnectFromDatabase();
}
