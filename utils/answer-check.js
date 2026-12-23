import { mainWords, normalize } from "./note-ranker.js";

const numberWords = Object.fromEntries(["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"].map((word, value) => [word, String(value)]));
Object.assign(numberWords, { twenty: "20", thirty: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90",
  hundred: "100", thousand: "1000", lakh: "100000", million: "1000000", crore: "10000000" });

const calendarWords = new Set(`today tomorrow yesterday tonight morning afternoon evening night noon midnight weekly monthly yearly daily
half quarter dozen सोमवार मंगलवार बुधवार गुरुवार शुक्रवार शनिवार रविवार आज कल परसों सुबह दोपहर शाम रात`.split(/\s+/).map(normalize));

// Short and full day and month names count as the same thing. "may" is handled apart.
const dayAndMonthNames = {};
for (const [full, ...short] of ["monday mon", "tuesday tue tues", "wednesday wed", "thursday thu thur thurs", "friday fri", "saturday sat",
  "sunday sun", "january jan", "february feb", "march mar", "april apr", "june jun", "july jul", "august aug", "september sep sept",
  "october oct", "november nov", "december dec"].map(group => group.split(" "))) {
  for (const name of [full, ...short]) dayAndMonthNames[name] = full;
}
const ordinalWords = Object.fromEntries(["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"]
  .map((word, index) => [word, `${index + 1}th`]));

const currencies = [
  ["inr", /₹|(?<![\p{L}])(?:rs\.?(?=\s*\d)|inr|rupees?|रुपये|रुपए|रुपया)(?![\p{L}])/u],
  ["usd", /\$|(?<![\p{L}])(?:usd|dollars?)(?![\p{L}])/u],
  ["eur", /€|(?<![\p{L}])(?:eur|euros?)(?![\p{L}])/u],
  ["gbp", /£|(?<![\p{L}])(?:gbp|pounds?)(?![\p{L}])/u],
  ["percent", /%|(?<![\p{L}])(?:percent|per cent|percentage|प्रतिशत)(?![\p{L}])/u],
];

const numberPattern = /\d{4}-\d{1,2}-\d{1,2}|\d+(?:[.:/]\d+)*/g;
const joinDigits = value => value.replace(/(?<=\d),(?=\d)/g, "");
const plainNumber = token => token.replace(/(?<!\d)0+(?=\d)/g, "").replace(/^(\d+)(?::0|:00|\.0+)$/, "$1");

/** Numbers, dates, times, money and links: each must be backed by a cited line. */
export function facts(text) {
  const value = normalize(text);
  const found = new Set();
  for (const [token] of joinDigits(value).matchAll(numberPattern)) found.add(plainNumber(token));
  for (const [, number] of value.matchAll(/(?<!\d)(\d+)(?:st|nd|rd|th)(?![\p{L}])/gu)) found.add(`${plainNumber(number)}th`);
  for (const [, half] of value.matchAll(/\d\s*(a\.?m|p\.?m)(?![\p{L}])/gu)) found.add(half.replace(".", ""));
  for (const word of value.match(/[\p{L}\p{M}]+/gu) ?? []) {
    if (Object.hasOwn(numberWords, word)) found.add(numberWords[word]);
    else if (Object.hasOwn(ordinalWords, word)) found.add(ordinalWords[word]);
    else if (Object.hasOwn(dayAndMonthNames, word)) found.add(dayAndMonthNames[word]);
    else if (calendarWords.has(word)) found.add(word);
  }
  if (/(?<![\p{L}])may\s+\d|\d(?:st|nd|rd|th)?\s+may(?![\p{L}])/u.test(value)) found.add("may");
  for (const [name, pattern] of currencies) if (pattern.test(value)) found.add(name);
  for (const [link] of value.matchAll(/(?:https?:\/\/|www\.)\S+/g)) found.add(link.replace(/[.,)]+$/, ""));
  return found;
}

const negators = /(?<![\p{L}\p{M}])(?:not|no|never|none|cannot|nothing|nobody|neither|nor|without|nahi|nahin|nhi|नहीं|नही|न|मत)(?![\p{L}\p{M}])|n't(?![\p{L}])/gu;
export const negations = text => normalize(text).match(negators)?.length ?? 0;
export const negated = text => negations(text) > 0;

// Words a sentence may use to report a note without the note containing them.
const neutral = new Set(mainWords("note notes says said according mentions mentioned lists shows also am pm"));

// Words that carry meaning of their own; numbers, money and dates are checked as facts.
const claimWords = text => mainWords(text).filter(word => !neutral.has(word));
function sentenceWords(text) {
  return (normalize(text).match(/[\p{L}\p{M}\p{N}']+/gu) ?? [])
    .filter(raw => !/\p{N}/u.test(raw) && !facts(raw).size)
    .flatMap(claimWords);
}

// Each number with the words around it: "rent 5000, deposit 10000" is two pieces.
function pieces(text) {
  const result = [];
  for (const segment of joinDigits(normalize(text)).split(/[,;|\n]|[.!?।](?=\s|$)|\s(?:and|but|और)\s/u)) {
    let words = [];
    let last;
    for (const raw of segment.match(/\d+(?:[.:/-]\d+)*|[\p{L}\p{M}']+/gu) ?? []) {
      const value = /\d/.test(raw) ? plainNumber(raw) : Object.hasOwn(numberWords, raw) ? numberWords[raw] : null;
      if (value === null) {
        if (!facts(raw).size) words.push(...claimWords(raw));
        continue;
      }
      last = { number: value, before: words, after: [] };
      result.push(last);
      words = [];
    }
    // Words after the last number belong to it; a segment without numbers stands alone.
    if (last) last.after = words;
    else result.push({ number: null, before: words, after: [] });
  }
  return result;
}

// A number must keep the label it has in the note.
function labelsMatch(sentence, line) {
  const written = pieces(line.text);
  const all = piece => [...piece.before, ...piece.after];
  return pieces(sentence).filter(piece => piece.number !== null).every(piece => {
    const same = written.filter(other => other.number === piece.number);
    const near = new Set(same.flatMap(all));
    const elsewhere = new Set(written.filter(other => other.number !== null && other.number !== piece.number).flatMap(all));
    if (all(piece).some(word => elsewhere.has(word) && !near.has(word))) return false;
    const label = piece.before.at(-1) ?? piece.after[0];
    if (!label || near.has(label)) return true;
    // A label from the title is safe only when the line has a single number.
    return line.titleWords.has(label) && written.filter(other => other.number !== null).length === 1;
  });
}

/**
 * True only if one cited line alone backs the sentence: every main word, every
 * fact, the same negation and the same number labels. The question is not evidence.
 */
export function supported(sentence, cited) {
  const words = sentenceWords(sentence);
  const needed = [...facts(sentence)];
  return cited.some(line => {
    const available = facts(line.text);
    const own = new Set(line.words);
    return needed.every(fact => available.has(fact))
      && negated(sentence) === negated(line.text)
      && words.every(word => own.has(word) || line.titleWords.has(word))
      && (words.some(word => own.has(word)) || needed.length > 0)
      && labelsMatch(sentence, line);
  });
}
