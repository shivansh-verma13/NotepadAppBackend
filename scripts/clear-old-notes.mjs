// Empties the old notes arrays of accounts that moved to the collection over 14 days ago.
// Take a verified backup first. Dry run unless --apply is given. MONGODB_URL must be set in the shell; .env is not read.
import { cli } from "./note-move.mjs";

try {
  const result = await cli(process.argv.slice(2), { clear: true });
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  // Only messages written by this tool are shown; others may hold the database address.
  console.error(error?.constructor === Error ? error.message : `Failed: ${error?.name}`);
  process.exitCode = 1;
}
