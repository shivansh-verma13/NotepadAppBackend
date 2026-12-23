export const MAX_SENT_LINES = 40;
export const MAX_SENT_NOTES = 8;
export const MAX_SENT_CHARS = 4800;

export function normalize(text) {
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

/** BM25 over every line, plus a boost when the note's title matches. */
export function rankLines(lines, terms) {
  // Count only the asked-for words, so a library of very many short lines stays fast.
  const seen = new Map();
  const inTitle = new Map();
  const counts = lines.map(line => {
    let title = inTitle.get(line.titleWords);
    if (!title) inTitle.set(line.titleWords, title = [...line.titleWords].filter(word => terms.has(word)));
    const map = new Map();
    for (const word of line.words) if (terms.has(word)) map.set(word, (map.get(word) ?? 0) + 1);
    if (!map.size && !title.length) return null;
    for (const term of new Set([...map.keys(), ...title])) seen.set(term, (seen.get(term) ?? 0) + 1);
    return map;
  });
  const average = lines.reduce((sum, line) => sum + line.words.length, 0) / (lines.length || 1) || 1;
  const idf = new Map();
  for (const term of terms.keys()) {
    const n = seen.get(term) ?? 0;
    idf.set(term, Math.log(1 + (lines.length - n + 0.5) / (n + 0.5)));
  }
  return lines.map((line, index) => {
    let score = 0;
    if (counts[index]) for (const [term, weight] of terms) {
      const tf = counts[index].get(term) ?? 0;
      if (tf) score += weight * idf.get(term) * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * line.words.length / average));
      if (line.titleWords.has(term)) score += weight * idf.get(term) * 0.5;
    }
    return { line, score };
  }).filter(entry => entry.score > 0).sort((a, b) => b.score - a.score);
}

export const wireLine = (line, id) => ({ id, title: line.title, line: line.text });

/** Best lines with one line either side, within what may be sent. */
export function selectLines(lines, ranked) {
  const chosen = new Set();
  const notes = new Set();
  let size = 2;
  const byPosition = new Map(lines.map(line => [`${line.note}:${line.index}`, line]));
  const add = line => {
    if (!line || chosen.has(line) || chosen.size >= MAX_SENT_LINES) return;
    if (!notes.has(line.note) && notes.size >= MAX_SENT_NOTES) return;
    const cost = JSON.stringify(wireLine(line, "L40")).length + 1;
    if (size + cost > MAX_SENT_CHARS) return;
    size += cost;
    chosen.add(line);
    notes.add(line.note);
  };
  for (const { line } of ranked) {
    if (chosen.size >= MAX_SENT_LINES) break;
    add(line);
    add(byPosition.get(`${line.note}:${line.index - 1}`));
    add(byPosition.get(`${line.note}:${line.index + 1}`));
  }
  const noteOrder = [...notes];
  return [...chosen].sort((a, b) => noteOrder.indexOf(a.note) - noteOrder.indexOf(b.note) || a.index - b.index);
}
