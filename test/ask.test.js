import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { askNotes } from "../controllers/ask-service.js";
import { facts, supported } from "../utils/answer-check.js";
import { mainWords } from "../utils/note-ranker.js";
import { splitLines } from "../utils/note-lines.js";
import { MAX_SENT_CHARS, MAX_SENT_LINES, MAX_SENT_NOTES } from "../utils/note-ranker.js";
import { caseNotes, fakeModel } from "./fixtures/fake-model.js";

const cases = JSON.parse(readFileSync(new URL("./fixtures/ask-cases.json", import.meta.url), "utf8"));

async function run(testCase, extra = {}) {
  const notes = caseNotes(testCase);
  const sent = [];
  let reads = 0;
  const result = await askNotes({
    question: testCase.question, previousQuestion: testCase.previousQuestion,
    loadNotes: async () => { reads++; return notes; }, meter: fakeModel(testCase, sent), model: "fake", ...extra,
  });
  return { result, notes, sent, reads };
}

test("a crafted library cannot hold up the server", async () => {
  const library = content => Array.from({ length: 50 }, (_, index) => ({ _id: String(index), title: "t", content, revision: 0 }));
  const words = Array.from({ length: 160 }, (_, index) => String.fromCharCode(97 + index % 26, 97 + Math.floor(index / 26))).join(" ");
  const meter = { call: async () => '{"answers":[],"words":[]}' };
  const started = performance.now();
  // Before the fix the first of these took about a minute on a fast machine.
  for (const content of [".".repeat(19999) + "x", "ab\n".repeat(6666)]) {
    await askNotes({ question: words, previousQuestion: words, loadNotes: async () => library(content), meter, model: "fake" });
  }
  assert.ok(performance.now() - started < 15000);
  assert.deepEqual(splitLines("Wait... Really?! \"Yes.\" ok.x").map(line => line.text), ["Wait... Really?! \"Yes.\" ok.x"]);
});

test("made-up Ask cases: exact quotes, no wrong numbers and absent answers say not found", async t => {
  assert.ok(cases.length >= 40);
  let absent = 0;
  let notFound = 0;
  for (const testCase of cases) {
    await t.test(testCase.id, async () => {
      const { expect } = testCase;
      if (testCase.category === "absent") absent++;
      if (expect.error) return assert.rejects(run(testCase), { status: expect.error });
      const { result, notes } = await run(testCase);
      if (testCase.category === "absent" && result.status === "not-found") notFound++;
      assert.equal(result.status, expect.status, JSON.stringify(result));
      const sources = result.sources ?? result.nearby;
      for (const source of sources) {
        const note = notes.find(item => item._id === source.noteId);
        assert.equal(note.content.slice(source.start, source.end), source.quote);
        assert.equal(source.title, note.title);
        assert.equal(source.revision, 0);
      }
      if (result.status === "not-found") return assert.ok(result.nearby.length <= 2);
      for (const sentence of result.sentences) {
        const cited = facts(sentence.sources.map(index => result.sources[index].quote).join("\n"));
        for (const fact of facts(sentence.text)) assert.ok(cited.has(fact), `${fact} is not in the cited lines`);
      }
      const shown = result.sentences.map(sentence => sentence.text).join(" | ");
      for (const part of expect.includes ?? []) assert.ok(shown.includes(part), `${part} missing from ${shown}`);
      for (const part of expect.excludes ?? []) assert.ok(!shown.includes(part), `${part} shown in ${shown}`);
    });
  }
  assert.ok(notFound >= absent * 0.9, `${notFound} of ${absent} absent cases said not found`);
});

const cited = (lines, title = "") => lines.map(text => ({ text, words: mainWords(text), titleWords: new Set(mainWords(title)) }));

test("invented, swapped or reversed claims are never trusted", () => {
  for (const [lines, sentence] of [
    [["Priya paid the rent on Friday"], "Rahul paid the rent on Friday."],
    [["Meet Priya on Friday about the office lease"], "Meet Rahul on Friday about the office lease."],
    [["Rent 5000 rupees, deposit 10000 rupees"], "The rent is 10000 rupees."],
    [["Rent 5000 rupees, deposit 10000 rupees"], "The deposit is 5000 rupees."],
    [["Rent five thousand, deposit ten thousand"], "The rent is ten thousand."],
    [["Rent 5000 deposit 10000"], "Rent is 10000."],
    [["Paid the electricity bill Monday", "Do not call Sam"], "You have not paid the electricity bill."],
    [["Priya paid the rent", "Rahul paid the water bill"], "Rahul paid the rent."],
    [["Peanuts trigger Asha, avoid them"], "Peanuts are safe for Asha."],
    [["Interest 5 rupees"], "The interest is 5%."],
    [["Rent is due on the 3rd"], "Rent is due on the 30th."],
    [["Rent is due on the 3rd"], "Rent is due on the 3 of the month."],
    [["Class moved to Tue"], "Class moved to Thursday."],
    [["Pay in the second week"], "Pay in the third week."],
  ]) assert.equal(supported(sentence, cited(lines)), false, sentence);
  for (const [lines, sentence, title] of [
    [["Rent 5000 rupees, deposit 10000 rupees"], "The rent is 5000 rupees."],
    [["Rent 5000 rupees, deposit 10000 rupees"], "The deposit is 10000 rupees."],
    [["Rent 5000 rupees, deposit 10000 rupees"], "The note says rent is 5000 rupees and deposit is 10000 rupees."],
    [["Interest 5 percent"], "The interest is 5%."],
    [["Class moved to Tue"], "The class moved to Tuesday."],
    [["Flight leaves on 12 Jan at 6:30 am."], "The flight leaves on 12 January at 6:30 am."],
    [["Carry the printed tickets."], "Carry the printed tickets for Goa.", "Goa trip"],
  ]) assert.equal(supported(sentence, cited(lines, title)), true, sentence);
});

test("only a few matching lines are sent, and the related-words call gets the question alone", async () => {
  const many = Array.from({ length: 30 }, (_value, note) => ({
    title: `Note ${note}`,
    content: Array.from({ length: 20 }, (_line, line) => `The parcel number ${line} waits at counter ${note} today.`).join("\n"),
  }));
  const big = await run({ id: "big", question: "Where is the parcel?", notes: many });
  const { lines } = JSON.parse(big.sent[0].text);
  assert.equal(big.sent.length, 1);
  assert.ok(lines.length <= MAX_SENT_LINES);
  assert.ok(new Set(lines.map(line => line.title)).size <= MAX_SENT_NOTES);
  assert.ok(JSON.stringify(lines).length <= MAX_SENT_CHARS);

  const weak = await run({ id: "weak", question: "What do I pay the landlord?", related: ["rent"],
    notes: [{ title: "Flat", content: "Rent is due.\n\nA private diary line." }] });
  assert.deepEqual(JSON.parse(weak.sent[0].text), { question: "What do I pay the landlord?" });
  assert.equal(weak.sent.length, 2);

  const empty = await run(cases.find(item => item.id === "absent-empty-library"));
  assert.equal(empty.sent.length, 0);
});

test("a note edited while the reply was written loses its quote", async () => {
  const testCase = cases.find(item => item.id === "present-key");
  const notes = caseNotes(testCase);
  let reads = 0;
  const result = await askNotes({
    question: testCase.question, model: "fake", meter: fakeModel(testCase),
    loadNotes: async () => (reads++ ? notes.map(note => ({ ...note, revision: 1 })) : notes),
  });
  assert.deepEqual(result, { status: "not-found", nearby: [] });
  assert.equal(reads, 2);
});

test("quotes-only style shows the lines and never the written sentence", async () => {
  const { result } = await run(cases.find(item => item.id === "present-rent"), { style: "quotes" });
  assert.deepEqual(result.sentences, [{ text: "Rent is 18000 rupees a month.", sources: [0] }]);
});

test("line offsets stay exact for long, multi-byte and Windows-style text", () => {
  const content = `  First line.\r\n\r\n${"🙂".repeat(300)}\n${"word ".repeat(100)}`;
  const lines = splitLines(content);
  for (const line of lines) {
    assert.equal(content.slice(line.start, line.end), line.text);
    assert.ok(line.text.length <= 240);
    assert.ok(line.text.isWellFormed());
  }
  assert.equal(lines[0].text, "First line.");
});
