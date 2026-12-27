import { setImmediate as breathe } from "node:timers/promises";
import { linesOf } from "./note-lines.js";
import { datesAbove } from "./note-dates.js";
import { formsOf, mainWords } from "./note-words.js";

export { mainWords, normalize } from "./note-words.js";

export const MAX_SENT_LINES = 40;
export const MAX_SENT_NOTES = 8;
export const MAX_SENT_CHARS = 4800;

export const wireLine = (line, id) => ({ id, title: line.title, line: line.text });
const wireSize = (title, text) => JSON.stringify(wireLine({ title, text }, "L40")).length + 1;

// The best score comes out first, and the earlier line wins a tie. Unlike a sort, this never
// blocks for long, and only the few lines that are wanted get put in order.
function createHeap(before) {
  const heap = [];
  return {
    push(item) {
      let at = heap.push(item) - 1;
      while (at > 0) {
        const parent = (at - 1) >> 1;
        if (!before(item, heap[parent])) break;
        heap[at] = heap[parent];
        at = parent;
      }
      heap[at] = item;
    },
    pop() {
      const top = heap[0];
      const item = heap.pop();
      if (!heap.length) return top;
      let at = 0;
      for (;;) {
        let child = 2 * at + 1;
        if (child + 1 < heap.length && before(heap[child + 1], heap[child])) child++;
        if (child >= heap.length || !before(heap[child], item)) break;
        heap[at] = heap[child];
        at = child;
      }
      heap[at] = item;
      return top;
    },
    get size() { return heap.length; },
  };
}

const SLICE_MS = 2;

/**
 * BM25 over every line, plus a boost when the note's title matches. A term also counts in its other
 * forms, such as paid for pay. Returns the best lines with one line either side and the dated line
 * they stand under, within what may be sent, and the best two for "nearby".
 *
 * A library can hold half a million lines, so only a few numbers are kept for each line that
 * matches, and the text of a line only once it is chosen. It stops for others every few milliseconds.
 */
export async function searchNotes(notes, terms) {
  let until = performance.now() + SLICE_MS;
  const rest = async () => {
    await breathe();
    until = performance.now() + SLICE_MS;
  };

  const names = [...terms.keys()];
  const weights = [...terms.values()];
  // Words as given win over forms of other words.
  const termAt = new Map(names.map((name, index) => [name, index]));
  for (const [index, name] of names.entries()) for (const form of formsOf(name)) if (!termAt.has(form)) termAt.set(form, index);
  const seen = names.map(() => 0);
  const titles = notes.map(note => {
    const words = new Set(mainWords(note.title ?? ""));
    return { words, terms: [...new Set([...words].map(word => termAt.get(word)).filter(term => term !== undefined))] };
  });

  // Matching lines: which note, which line in it, how many main words, where its counts start.
  const noteOf = [];
  const indexOf = [];
  const wordsIn = [];
  const countsFrom = [];
  const counts = []; // Pairs: a term, then how often the line has it.
  const times = names.map(() => 0); // Counts for one line; zero again after each.
  let lines = 0;
  let words = 0;

  for (const [noteAt, note] of notes.entries()) {
    const title = titles[noteAt];
    let index = 0;
    for (const { text } of linesOf(note.content ?? "")) {
      if (performance.now() > until) await rest();
      const own = mainWords(text);
      lines++;
      words += own.length;
      const start = counts.length;
      const matched = [];
      for (const word of own) {
        const term = termAt.get(word);
        if (term !== undefined && !times[term]++) matched.push(term);
      }
      if (matched.length || title.terms.length) {
        noteOf.push(noteAt);
        indexOf.push(index);
        wordsIn.push(own.length);
        countsFrom.push(start);
        for (const term of title.terms) seen[term]++;
        for (const term of matched) {
          counts.push(term, times[term]);
          if (!title.terms.includes(term)) seen[term]++;
          times[term] = 0;
        }
      }
      index++;
    }
  }
  countsFrom.push(counts.length);

  const average = words / (lines || 1) || 1;
  const worth = seen.map((n, term) => weights[term] * Math.log(1 + (lines - n + 0.5) / (n + 0.5)));
  const titleScores = titles.map(title => title.terms.reduce((sum, term) => sum + worth[term] * 0.5, 0));
  const scores = new Float64Array(noteOf.length);
  const ranked = createHeap((a, b) => scores[a] > scores[b] || (scores[a] === scores[b] && a < b));
  for (let line = 0; line < noteOf.length; line++) {
    if (performance.now() > until) await rest();
    const length = 1.2 * (0.25 + 0.75 * wordsIn[line] / average);
    let score = titleScores[noteOf[line]];
    for (let at = countsFrom[line]; at < countsFrom[line + 1]; at += 2) {
      const tf = counts[at + 1];
      score += worth[counts[at]] * (tf * 2.2) / (tf + length);
    }
    scores[line] = score;
    if (score > 0) ranked.push(line);
  }

  // Where each line of a note starts and ends and what dates it, worked out only for notes that are looked at.
  const looked = new Map();
  const look = async noteAt => {
    if (looked.has(noteAt)) return;
    const { title, content } = notes[noteAt];
    const places = [];
    const dating = []; // One entry for each line where the date changes.
    for (const { start, end, under, date } of datesAbove(title ?? "", content ?? "")) {
      if (performance.now() > until) await rest();
      const now = dating.at(-1);
      if (!now || now.under !== under || now.date !== date) dating.push({ from: places.length / 2, under, date });
      places.push(start, end);
    }
    looked.set(noteAt, { places, dating });
  };
  const position = (noteAt, index) => {
    const { places } = looked.get(noteAt);
    return index >= 0 && index * 2 < places.length ? { start: places[index * 2], end: places[index * 2 + 1] } : null;
  };
  const above = (noteAt, index) => {
    const { dating } = looked.get(noteAt);
    let low = 0;
    let high = dating.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (dating[middle].from <= index) low = middle;
      else high = middle - 1;
    }
    return dating[low];
  };
  const opened = new Map();
  const open = (noteAt, index) => {
    const key = `${noteAt}:${index}`;
    if (!opened.has(key)) {
      const note = notes[noteAt];
      const { start, end } = position(noteAt, index);
      const text = note.content.slice(start, end);
      const { under, date } = above(noteAt, index);
      opened.set(key, { start, end, text, index, words: mainWords(text), titleWords: titles[noteAt].words,
        date, heading: null, under: under === null ? null : { noteAt, index: under },
        note: String(note._id), title: note.title ?? "", revision: note.revision ?? 0 });
    }
    return opened.get(key);
  };

  const chosen = new Set();
  const chosenNotes = new Set();
  const smallest = new Map();
  let size = 2;
  const hasRoom = noteAt => {
    if (chosen.size >= MAX_SENT_LINES || (!chosenNotes.has(noteAt) && chosenNotes.size >= MAX_SENT_NOTES)) return false;
    if (!smallest.has(noteAt)) smallest.set(noteAt, wireSize(notes[noteAt].title ?? "", "x"));
    return size + smallest.get(noteAt) <= MAX_SENT_CHARS;
  };
  const add = (noteAt, index) => {
    if (!hasRoom(noteAt)) return;
    const title = notes[noteAt].title ?? "";
    const place = position(noteAt, index);
    if (!place || chosen.has(opened.get(`${noteAt}:${index}`))) return;
    const cost = wireSize(title, notes[noteAt].content.slice(place.start, place.end));
    if (size + cost > MAX_SENT_CHARS) return;
    size += cost;
    chosen.add(open(noteAt, index));
    chosenNotes.add(noteAt);
  };
  const nearby = [];
  const leastSize = wireSize("", "x");
  while (ranked.size && (nearby.length < 2 || (chosen.size < MAX_SENT_LINES && size + leastSize <= MAX_SENT_CHARS))) {
    if (performance.now() > until) await rest();
    const line = ranked.pop();
    const noteAt = noteOf[line];
    if (nearby.length >= 2 && !hasRoom(noteAt)) continue;
    await look(noteAt);
    if (nearby.length < 2) nearby.push(open(noteAt, indexOf[line]));
    add(noteAt, indexOf[line]);
    // A line under "4 March" needs that line to be understood.
    const under = opened.get(`${noteAt}:${indexOf[line]}`)?.under;
    if (under) add(noteAt, under.index);
    add(noteAt, indexOf[line] - 1);
    add(noteAt, indexOf[line] + 1);
  }
  for (const line of chosen) if (line.under) line.heading = open(line.under.noteAt, line.under.index);
  const noteOrder = [...chosenNotes].map(noteAt => String(notes[noteAt]._id));
  const sent = [...chosen].sort((a, b) => noteOrder.indexOf(a.note) - noteOrder.indexOf(b.note) || a.index - b.index);
  return { lines, sent, nearby };
}
