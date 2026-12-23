import { setImmediate as breathe } from "node:timers/promises";
import { linesOf } from "./note-lines.js";

export const MAX_SENT_LINES = 40;
export const MAX_SENT_NOTES = 8;
export const MAX_SENT_CHARS = 4800;

export function normalize(text) {
  // Plain English needs none of the steps below, and they are most of the work.
  if (typeof text === "string" && /^[\x00-\x7f]*$/.test(text)) return text.toLowerCase();
  return String(text).normalize("NFKC").toLowerCase()
    .replace(/[०-९]/g, digit => String(digit.charCodeAt(0) - 0x0966))
    // Nukta and chandrabindu are often left out when typing Hindi.
    .normalize("NFD").replace(/\u093c/g, "").normalize("NFC")
    .replace(/\u0901/g, "\u0902")
    .replace(/[’‘]/g, "'");
}

// Common words in English, Hindi and Hindi written in English letters.
const stopWords = new Set(`a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its
may me might my of on or our she should that the their them then there these they this those to was we were what when where which
who whom why will with would you your yes no not never none nothing about any much many please tell give say said
aa aap aapka aur bhi ek hai hain ho hoga hogi hota hoti hu hum ka kab kahan kaha kaisa kaise kar karna karni ke ki kis kisko kitna
kitne kitni ko koi kya kyon kyun liye mein mera mere meri mujhe na nahi nahin par pe se tha thi tum wala wali wo woh yaar yeh ye
और का की के को में से पर है हैं था थी थे हो होगा होगी क्या कब कहाँ कहां कहा कैसे कैसा कौन कितना कितने कितनी किस मेरा मेरी मेरे मुझे यह वह ये वो एक भी ही तो न नहीं नही मत लिए कि जो आप हम`
  .split(/\s+/).map(normalize));

export function stem(word) {
  if (/^[a-z]+$/.test(word)) {
    if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
    if (word.length > 4 && /(?:ch|sh|ss|x|z)es$/.test(word)) word = word.slice(0, -2);
    else if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) word = word.slice(0, -1);
    if (word.length > 5 && word.endsWith("ing")) word = word.slice(0, -3);
    else if (word.length > 4 && word.endsWith("ed")) word = word.slice(0, -2);
    return word.length > 3 && word.endsWith("e") ? word.slice(0, -1) : word;
  }
  return word.replace(/(?:ियों|ियां)$/u, "ी").replace(/(?<=..)(?:ओं|एं|ों|ें|ीं)$/u, "");
}

export function mainWords(text) {
  const found = normalize(text).replace(/n't\b/g, " ").replace(/'s\b/g, "").match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return found.filter(word => !stopWords.has(word) && (word.length > 1 || /\p{N}/u.test(word))).map(stem);
}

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
 * BM25 over every line, plus a boost when the note's title matches. Returns the best lines with
 * one line either side, within what may be sent, and the best two for "nearby".
 *
 * A library can hold half a million lines, so only a few numbers are kept for each line that
 * matches, and the text of a line only once it is chosen. It stops for others every few milliseconds.
 */
export async function searchNotes(notes, terms, wanted) {
  let until = performance.now() + SLICE_MS;
  const rest = async () => {
    await breathe();
    until = performance.now() + SLICE_MS;
  };

  const names = [...terms.keys()];
  const weights = [...terms.values()];
  const termAt = new Map(names.map((name, index) => [name, index]));
  const wantedWords = new Set(wanted);
  const found = new Set();
  const seen = names.map(() => 0);
  const titles = notes.map(note => {
    const words = new Set(mainWords(note.title ?? ""));
    return { words, has: names.map(name => words.has(name)) };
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
    const inTitle = title.has.includes(true);
    let titleCounted = false;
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
      if (matched.length || inTitle) {
        noteOf.push(noteAt);
        indexOf.push(index);
        wordsIn.push(own.length);
        countsFrom.push(start);
        for (const term of matched) counts.push(term, times[term]);
        for (let term = 0; term < names.length; term++) if (times[term] || title.has[term]) seen[term]++;
        for (const word of own) if (wantedWords.has(word)) found.add(word);
        if (!titleCounted) for (const word of title.words) if (wantedWords.has(word)) found.add(word);
        titleCounted = true;
        for (const term of matched) times[term] = 0;
      }
      index++;
    }
  }
  countsFrom.push(counts.length);

  const average = words / (lines || 1) || 1;
  const rarity = seen.map(n => Math.log(1 + (lines - n + 0.5) / (n + 0.5)));
  const scores = new Float64Array(noteOf.length);
  const ranked = createHeap((a, b) => scores[a] > scores[b] || (scores[a] === scores[b] && a < b));
  for (let line = 0; line < noteOf.length; line++) {
    if (performance.now() > until) await rest();
    const { has } = titles[noteOf[line]];
    for (let at = countsFrom[line]; at < countsFrom[line + 1]; at += 2) times[counts[at]] = counts[at + 1];
    let score = 0;
    for (let term = 0; term < names.length; term++) {
      const tf = times[term];
      if (tf) score += weights[term] * rarity[term] * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * wordsIn[line] / average));
      if (has[term]) score += weights[term] * rarity[term] * 0.5;
      times[term] = 0;
    }
    scores[line] = score;
    if (score > 0) ranked.push(line);
  }

  // Where each line of a note starts and ends, worked out only for notes that are looked at.
  const positions = new Map();
  const position = (noteAt, index) => {
    if (!positions.has(noteAt)) positions.set(noteAt, [...linesOf(notes[noteAt].content ?? "")].flatMap(({ start, end }) => [start, end]));
    const all = positions.get(noteAt);
    return index >= 0 && index * 2 < all.length ? { start: all[index * 2], end: all[index * 2 + 1] } : null;
  };
  const opened = new Map();
  const open = (noteAt, index) => {
    const key = `${noteAt}:${index}`;
    if (!opened.has(key)) {
      const note = notes[noteAt];
      const { start, end } = position(noteAt, index);
      const text = note.content.slice(start, end);
      opened.set(key, { start, end, text, index, words: mainWords(text), titleWords: titles[noteAt].words,
        note: String(note._id), title: note.title ?? "", revision: note.revision ?? 0 });
    }
    return opened.get(key);
  };

  const chosen = new Set();
  const chosenNotes = new Set();
  const smallest = new Map();
  let size = 2;
  const add = (noteAt, index) => {
    if (chosen.size >= MAX_SENT_LINES || (!chosenNotes.has(noteAt) && chosenNotes.size >= MAX_SENT_NOTES)) return;
    const title = notes[noteAt].title ?? "";
    if (!smallest.has(noteAt)) smallest.set(noteAt, wireSize(title, "x"));
    if (size + smallest.get(noteAt) > MAX_SENT_CHARS) return;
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
    if (nearby.length < 2) nearby.push(open(noteAt, indexOf[line]));
    add(noteAt, indexOf[line]);
    add(noteAt, indexOf[line] - 1);
    add(noteAt, indexOf[line] + 1);
  }
  const noteOrder = [...chosenNotes].map(noteAt => String(notes[noteAt]._id));
  const sent = [...chosen].sort((a, b) => noteOrder.indexOf(a.note) - noteOrder.indexOf(b.note) || a.index - b.index);
  return { lines, found, sent, nearby };
}
