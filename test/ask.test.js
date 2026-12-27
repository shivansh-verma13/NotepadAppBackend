import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { askNotes } from "../controllers/ask-service.js";
import { facts, supported } from "../utils/answer-check.js";
import { datesAbove, onlyDate, readDates } from "../utils/note-dates.js";
import { formsOf, similarWords } from "../utils/note-words.js";
import { mainWords, searchNotes } from "../utils/note-ranker.js";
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

test("the largest library fits in a small heap, even when every line matches", () => {
  // Before the fix this ran out of memory at four times this heap.
  const script = `
    import { askNotes } from "./controllers/ask-service.js";
    const notes = Array.from({ length: 50 }, (_, index) => ({ _id: String(index), title: "t", content: "1\\n".repeat(10000), revision: 0 }));
    const meter = { call: async ({ text }) => JSON.stringify({ answers: [{ text: "1", lines: [JSON.parse(text).lines[0].id] }] }) };
    const result = await askNotes({ question: "1", loadNotes: async () => notes, meter, model: "fake" });
    console.log(result.status, result.sources[0].start);`;
  const out = execFileSync(process.execPath, ["--max-old-space-size=64", "--input-type=module", "-e", script],
    { cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 60000 });
  assert.equal(out.trim(), "answered 0");
});

test("a question without a searchable word never reads the notes", async () => {
  const { result, reads, sent } = await run({ id: "none", question: "What is the?", previousQuestion: "and it?", notes: [{ title: "t", content: "What is the" }] });
  assert.deepEqual([result, reads, sent.length], [{ status: "not-found", nearby: [] }, 0, 0]);
});

test("notes are read again only for the lines that were used, and each search takes a turn", async () => {
  const testCase = { id: "again", question: "What do I pay the landlord?", related: ["rent"], notes: [{ title: "Flat", content: "Rent is due." }, { title: "Shed", content: "Paint." }],
    reply: { answers: [{ text: "Rent is due.", cite: ["Rent"] }] } };
  const asked = [];
  const turns = [];
  let inside = false;
  const { result } = await run(testCase, {
    loadNotes: async ids => { asked.push([inside, ids?.length]); return caseNotes(testCase); },
    inTurn: async (job, options) => { turns.push(options?.urgent ?? false); inside = true; try { return await job(); } finally { inside = false; } },
  });
  assert.equal(result.status, "answered");
  assert.deepEqual(turns, [false, true]);
  assert.deepEqual(asked, [[true, undefined], [true, undefined], [false, 1]]);
});

test("the best lines come first, ties go to the earlier line, and neighbours come along", async () => {
  const notes = Array.from({ length: 30 }, (_value, note) => ({ _id: String(note), title: "t", revision: 0,
    content: `before ${note}\n${"kite ".repeat(note % 10 + 1)}${"filler ".repeat(12 - note % 10)}\nafter ${note}` }));
  const { lines, nearby, sent } = await searchNotes(notes, new Map([["kit", 1]]));
  assert.equal(lines, 90);
  assert.deepEqual(nearby.map(line => line.note), ["9", "19"]);
  assert.deepEqual([...new Set(sent.map(line => line.note))], ["9", "19", "29", "8", "18", "28", "7", "17"]);
  assert.deepEqual(sent.slice(0, 3).map(line => line.index), [0, 1, 2]);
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

const loose = text => mainWords(text).flatMap(formsOf);

test("a verb is found in its other forms, but the checker still tells them apart", async () => {
  for (const [asked, written] of [["pay", "paid"], ["buy", "bought"], ["bought", "buying"], ["go", "went"], ["stop", "stopped"], ["try", "tried"], ["woman", "women"]]) {
    assert.ok(loose(asked).includes(mainWords(written)[0]), `${asked} ${written}`);
  }
  const notes = [{ _id: "1", title: "Home", content: "Remember the plumber paperwork.\nPaid the plumber 1,800 rupees." }];
  const { sent, nearby } = await searchNotes(notes, new Map([["pay", 1], ["plumb", 1]]));
  assert.equal(nearby[0].text, "Paid the plumber 1,800 rupees.");
  assert.equal(sent.length, 2);
  assert.equal(supported("You paid the plumber 1,800 rupees.", cited(["Pay the plumber 1,800 rupees."])), false);
  assert.equal(supported("You bought a dog.", cited(["Bought a puppy."])), false);
});

test("everyday words join a question to a note without joining unlike things", () => {
  assert.ok(similarWords("dog").includes("puppy"));
  assert.ok(similarWords("pet").includes("dog") && similarWords("dog").includes("pet"));
  assert.ok(!similarWords("dog").includes("cat"));
  assert.ok(similarWords("bought").includes(mainWords("purchase")[0]));
  assert.deepEqual(similarWords("constructor"), []);
});

test("a reworded question finds its note, with or without help from the model", async () => {
  const other = Array.from({ length: 30 }, (_value, index) => ({ title: `List ${index}`, content: "Get new curtains.\nWe got home late." }));
  const question = "When did we get our new dog?";
  const fact = "We brought home the puppy, Biscuit, on 4 January 2026.";
  const { result, sent } = await run({ id: "dog", question, notes: [...other, { title: "Puppy", content: `${fact}\nShe chews shoes.` }],
    reply: { answers: [{ text: "You brought home the puppy, Biscuit, on 4 January 2026.", cite: ["Biscuit"] }] } });
  assert.equal(sent.length, 1, "an everyday word needs no extra call");
  assert.equal(result.sentences[0].text, "You brought home the puppy, Biscuit, on 4 January 2026.");

  // Every word of the question is somewhere in the notes, but never together. That used to stop the extra call.
  const scattered = await run({ id: "race", question: "When was the canoe race in Kerala?", related: ["regatta"],
    notes: [{ title: "a", content: "Canoe paint." }, { title: "b", content: "Race car toy." }, { title: "c", content: "Kerala banana chips." }, { title: "d", content: "Regatta on 9 May." }],
    reply: { answers: [{ text: "The regatta is on 9 May.", cite: ["Regatta"] }] } });
  assert.equal(scattered.sent.length, 2);
  assert.equal(scattered.result.sentences[0].text, "The regatta is on 9 May.");

  // One line that speaks of the whole question costs a single call.
  const plain = await run({ id: "plain", question: "How much did I pay the plumber?", notes: [{ title: "Home", content: "Paid the plumber 1,800 rupees." }] });
  assert.equal(plain.sent.length, 1);
});

test("dates are read exactly, and only a line that is nothing else dates the lines below it", () => {
  for (const text of ["4 March 2025", "Tue, 4 Mar 2025", "March 4th, 2025", "2025-03-04", "Diary - 4 March 2025"]) {
    const { day, month, year } = onlyDate(text) ?? {};
    assert.deepEqual([day, month, year], [4, 3, 2025], text);
  }
  assert.deepEqual(onlyDate("25/12/2025"), { day: 25, month: 12, year: 2025, weekday: undefined });
  assert.equal(onlyDate("3/4/2025").month, undefined, "it may be March or April");
  for (const text of ["Rent due 4 March", "12-16 March", "4 March to 6 April", "March", "Version 1.2.10", "Monday"]) assert.equal(onlyDate(text), null, text);

  const dates = (title, ...lines) => [...datesAbove(title, lines.join("\n"))];
  assert.deepEqual(dates("", "4 March 2025", "Fixed the fan.", "Sold the scooter.", "6 March, office", "Met Asha.", "7 March 2025", "Slept.", "Call Ravi on Friday.", "Ate cake.")
    .map(({ under, date }) => [under, date?.day]),
  [[null, undefined], [0, 4], [0, 4], [0, 4], [3, undefined], [3, undefined], [5, 7], [5, 7], [5, undefined]]);

  // Anything that starts something else ends the date.
  for (const heading of ["April", "April 2025:", "5/3", "5-3", "5th:", "2024", "In 2019 we moved", "५ मार्च", "5 मार्च", "मार्च", "५/३/२०२५", "Last week:", "Monday", "सोमवार",
    "To do:", "Plans for next month", "Maybe:", "Ideas:", "# Old diary", "5 March"]) {
    const { date } = dates("4 March 2025", heading, "Paid rent").at(-1);
    assert.ok(date === null || date.day !== 4, heading);
  }
  const parts = dates("4 March 2025", "Paid rent", "", "From my old diary", "Bought a puppy");
  assert.deepEqual(parts.map(({ date }) => date?.day), [4, undefined, undefined]);
  // Lines set apart by blank lines, or below the date and a blank line, are not a new part.
  assert.deepEqual(dates("", "4 March 2025", "", "Paid rent", "", "Bought a puppy", "", "Slept.").map(({ date }) => date?.day), [undefined, 4, 4, 4]);

  const started = performance.now();
  for (const text of ["1 ".repeat(10000), "mon, ".repeat(4000), "4 march ".repeat(2500), "12-12-".repeat(3300), " ".repeat(20000) + "4"]) readDates(text);
  assert.ok(performance.now() - started < 2000);
});

test("a sentence may take the date its line stands under, and nothing else", () => {
  const under = (heading, text) => [{ text, words: mainWords(text), titleWords: new Set(), date: onlyDate(heading), heading: null }];
  for (const [heading, line, sentence] of [
    ["4 March 2025", "Today I repainted the balcony railing.", "You repainted the balcony railing on 4 March 2025."],
    ["4 March 2025", "Today I repainted the balcony railing.", "On 4 March, you repainted the balcony railing."],
    ["2025-03-04", "Paid Ravi 500 rupees.", "You paid Ravi 500 rupees on 4 March 2025."],
    ["4 March 2025", "I met my accountant and paid him ₹1,800.", "You met your accountant and paid him ₹1800 on 4 March 2025."],
    ["4 March 2025", "Priya paid Ravi", "Priya paid Ravi on 4 March 2025."],
    ["4 March 2025", "[x] Paid rent", "You paid the rent on 4 March 2025."],
    ["4 March 2025", "Cancelled the dentist visit", "You cancelled the dentist visit on 4 March 2025."],
  ]) assert.equal(supported(sentence, under(heading, line)), true, sentence);
  for (const [heading, line, sentence] of [
    ["4 March 2025", "Repainted the railing.", "You repainted the railing on 5 March 2025."],
    ["4 March 2025", "Repainted the railing.", "You repainted the railing on 4 March 2024."],
    ["4 March", "Repainted the railing.", "You repainted the railing on 4 March 2025."],
    ["3/4/2025", "Repainted the railing.", "You repainted the railing on 3 April 2025."],
    ["4 March 2025", "Paid Ravi 500 rupees.", "You paid Ravi 4 rupees on 4 March 2025."],
    ["4 March 2025", "Paid Ravi 5 rupees.", "You paid Ravi 2025 rupees."],
    ["4 March 2025", "Repainted the railing.", "You repainted the railing in 4 days."],
    ["4 March 2025", "Did not repaint the railing.", "You did repaint the railing on 4 March 2025."],
    ["4 March 2025", "Renew the insurance.", "You renewed the insurance on 4 March 2025."],
    ["4 March 2025", "Dentist tomorrow.", "Dentist on 4 March 2025."],
    ["4 March 2025", "Will repaint the railing.", "You repaint the railing on 4 March 2025."],
    ["4 March 2025", "Need to call Ravi.", "You call Ravi on 4 March 2025."],
    ["4 March 2025", "Dentist on Friday.", "Dentist on 4 March 2025."],
    ["4 March 2025", "Dentist on 9 April.", "Dentist on 4 March 2025."],
    ["4 March 2025", "Repainted the railing.", "Priya repainted the railing on 4 March 2025."],
    ["4 March 2025", "Repainted the railing.", "It was 4 March 2025."],
    ["4 March 2025", "Want to visit Goa", "You visit Goa on 4 March 2025."],
    ["4 March 2025", "Want to visit Goa", "You want to visit Goa on 4 March 2025."],
    ["4 March 2025", "Maybe visited Goa", "You visited Goa on 4 March 2025."],
    ["4 March 2025", "Cancelled dentist visit", "You had a dentist visit on 4 March 2025."],
    ["4 March 2025", "Skipped the gym", "You did the gym on 4 March 2025."],
    ["4 March 2025", "didnt go to gym", "You did go to gym on 4 March 2025."],
    ["4 March 2025", "Did the plumber come?", "The plumber did come on 4 March 2025."],
    ["4 March 2025", "Paid the plumber?", "You paid the plumber on 4 March 2025."],
    ["4 March 2025", "[ ] pay rent", "You pay rent on 4 March 2025."],
    ["4 March 2025", "☐ Paid rent", "You paid rent on 4 March 2025."],
    ["4 March 2025", "Pay rent", "You pay rent on 4 March 2025."],
    ["4 March 2025", "Dreamt I won the lottery", "You won the lottery on 4 March 2025."],
    ["4 March 2025", "Ravi said he paid rent", "You paid rent on 4 March 2025."],
    ["4 March 2025", "Ravi said he paid rent", "Ravi paid rent on 4 March 2025."],
    ["4 March 2025", "Priya paid Ravi", "Ravi paid Priya on 4 March 2025."],
    ["4 March 2025", "Paid rent", "You were paid rent on 4 March 2025."],
    ["4 March 2025", "Finished report", "You finished report by 4 March 2025."],
    ["4 March 2025", "Paid Ravi $500", "You paid Ravi 500 on 4 March 2025."],
  ]) assert.equal(supported(sentence, under(heading, line)), false, sentence);
});

test("a date in a title or on a line above reaches the answer, with that line as its source", async () => {
  const filler = Array.from({ length: 12 }, (_value, index) => `Nothing much ${index}.`).join("\n");
  const line = "Today I repainted the balcony railing.";
  const answer = "You repainted the balcony railing on 4 March 2025.";
  const question = "When did I repaint the balcony railing?";
  const reply = { answers: [{ text: answer, cite: ["railing"] }] };

  const above = await run({ id: "above", question, notes: [{ title: "Diary", content: `4 March 2025\n${filler}\n${line}` }], reply });
  assert.ok(JSON.parse(above.sent[0].text).lines.some(item => item.line === "4 March 2025"), "the date is sent");
  assert.deepEqual(above.result.sentences, [{ text: answer, sources: [0, 1] }]);
  assert.deepEqual(above.result.sources.map(source => source.quote), [line, "4 March 2025"]);

  const titled = await run({ id: "titled", question, notes: [{ title: "4 March 2025", content: `${filler}\n${line}` }], reply });
  assert.deepEqual(titled.result.sentences, [{ text: answer, sources: [0] }]);
  assert.equal(titled.result.sources[0].title, "4 March 2025");

  // Not certain enough to say, so the two lines are quoted as they are.
  const trip = await run({ id: "trip", question, notes: [{ title: "Diary", content: `Goa trip, 4 March 2025\n${filler}\n${line}` }],
    reply: { answers: [{ text: answer, cite: ["railing", "Goa"] }] } });
  assert.deepEqual(trip.result.sentences.map(sentence => sentence.text), [line, "Goa trip, 4 March 2025"]);
});

test("a note full of dates cannot hold up or break the search", async () => {
  const notes = Array.from({ length: 50 }, (_value, index) => ({ _id: String(index), title: "4 March 2025", content: "4 March 2025\n".repeat(1500), revision: 0 }));
  const started = performance.now();
  const { sent } = await searchNotes(notes, new Map([["march", 1]]));
  assert.ok(sent.length > 1);
  assert.ok(performance.now() - started < 5000);
});

test("no note can hold up everybody else while it is read for dates", async () => {
  const fill = unit => unit.repeat(Math.ceil(1_000_000 / unit.length)).slice(0, 1_000_000);
  for (const unit of ["1\n", "é1\n", "\uFDFA1\n", "1 may\n", "1-"]) {
    let last = performance.now();
    let longest = 0;
    let running = true;
    const tick = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    await searchNotes([{ _id: "1", title: "rent", content: fill(unit), revision: 0 }], new Map([["rent", 1]]));
    running = false;
    assert.ok(longest < 250, `${JSON.stringify(unit)} held up the server for ${Math.round(longest)}ms`);
  }
});

test("a negation typed without its apostrophe still counts", () => {
  for (const word of ["didnt", "dont", "wasnt", "couldnt"]) assert.equal(supported("You did go to the gym.", cited([`${word} go to the gym`])), false, word);
  assert.equal(supported("You did not go to the gym.", cited(["didnt go to the gym"])), true);
});
