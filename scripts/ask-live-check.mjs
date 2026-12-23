// Manual check of the made-up Ask cases against a real model. It spends real
// allowance and is never run by the tests or CI.
import "dotenv/config";
import { readFileSync } from "node:fs";
import { askNotes } from "../controllers/ask-service.js";
import { parseModelJson } from "../controllers/ai-meter.js";
import { createWorkersAI, neuronsFor, TEXT_MODELS } from "../controllers/workers-ai.js";
import { readAiConfig } from "../utils/ai-access.js";
import { facts } from "../utils/answer-check.js";
import { caseNotes } from "../test/fixtures/fake-model.js";

const config = readAiConfig();
if (!process.argv.includes("--live") || !config.enabled) {
  console.log("Nothing sent. Set the NOTES_AI_* values and pass --live to use real allowance.");
  process.exit(0);
}
const adapter = createWorkersAI(config);
const cases = JSON.parse(readFileSync(new URL("../test/fixtures/ask-cases.json", import.meta.url), "utf8"))
  .filter(testCase => testCase.category !== "malformed");

for (const model of Object.keys(TEXT_MODELS)) {
  const tally = { wrongStatus: 0, badQuotes: 0, wrongNumbers: 0, failed: 0, absent: 0, notFound: 0, neurons: 0 };
  for (const testCase of cases) {
    const notes = caseNotes(testCase);
    const meter = { async call({ timeout, ...request }) {
      const reply = await adapter.run({ model, ...request, signal: AbortSignal.timeout(20000) });
      tally.neurons += neuronsFor(model, reply.usage) ?? 0;
      parseModelJson(reply.text);
      return reply.text;
    } };
    try {
      const result = await askNotes({ question: testCase.question, previousQuestion: testCase.previousQuestion, loadNotes: async () => notes, meter, model });
      const sources = result.sources ?? result.nearby;
      tally.badQuotes += sources.filter(source => notes.find(note => note._id === source.noteId).content.slice(source.start, source.end) !== source.quote).length;
      for (const sentence of result.sentences ?? []) {
        const cited = facts(sentence.sources.map(index => result.sources[index].quote).join("\n"));
        tally.wrongNumbers += [...facts(sentence.text)].filter(fact => !cited.has(fact)).length;
      }
      if (testCase.category === "absent") {
        tally.absent++;
        if (result.status === "not-found") tally.notFound++;
      }
      if (result.status !== testCase.expect.status) {
        tally.wrongStatus++;
        console.log(`  ${model} ${testCase.id}: ${result.status}`);
      }
    } catch (error) {
      tally.failed++;
      console.log(`  ${model} ${testCase.id}: ${error.status ?? error.message}`);
    }
  }
  console.log(model, { ...tally, neurons: Math.round(tally.neurons), cases: cases.length });
}
