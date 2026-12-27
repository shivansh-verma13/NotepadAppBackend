import { dayNames, monthNames, namesOtherTime, readDates, sameDate } from "./note-dates.js";
import { mainWords, normalize } from "./note-words.js";

const numberWords = Object.fromEntries(["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"].map((word, value) => [word, String(value)]));
Object.assign(numberWords, { twenty: "20", thirty: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90",
  hundred: "100", thousand: "1000", lakh: "100000", million: "1000000", crore: "10000000" });

const calendarWords = new Set(`today tomorrow yesterday tonight morning afternoon evening night noon midnight weekly monthly yearly daily
half quarter dozen सोमवार मंगलवार बुधवार गुरुवार शुक्रवार शनिवार रविवार आज कल परसों सुबह दोपहर शाम रात`.split(/\s+/).map(normalize));

// Short and full names count as the same thing. "may" is handled apart.
const { may: _may, ...dayAndMonthNames } = { ...dayNames, ...monthNames };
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

const negators = /(?<![\p{L}\p{M}])(?:not|no|never|none|cannot|nothing|nobody|neither|nor|without|nahi|nahin|nhi|नहीं|नही|न|मत|(?:did|do|does|was|were|is|are|has|have|had|ca|could|wo|would|should)nt)(?![\p{L}\p{M}])|n't(?![\p{L}])/gu;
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

/** One line alone backs the sentence: every main word, every fact, the same negation and the same number labels. */
function backed(sentence, line) {
  const words = sentenceWords(sentence);
  const needed = [...facts(sentence)];
  const available = facts(line.text);
  const own = new Set(line.words);
  return needed.every(fact => available.has(fact))
    && negated(sentence) === negated(line.text)
    && words.every(word => own.has(word) || line.titleWords.has(word))
    && (words.some(word => own.has(word)) || needed.length > 0)
    && labelsMatch(sentence, line);
}

// A note says "I" and the answer says "you". Nothing else is changed, so "Renew" is not "renewed".
const speaker = { i: "you", we: "you", me: "you", us: "you", my: "your", our: "your", mine: "yours", ours: "yours", myself: "yourself",
  ourselves: "yourself", yourselves: "yourself", am: "are", was: "were" };
const skipped = new Set(["a", "an", "the", "today"]);
const sameWords = text => (joinDigits(normalize(text)).match(/\d+(?:[.:/-]\d+)*|[\p{L}\p{M}\p{N}]+/gu) ?? [])
  .filter(word => !skipped.has(word)).map(word => Object.hasOwn(speaker, word) ? speaker[word] : word);

const irregularPast = new Set(`was were had did began bent bit blew broke brought built burnt bought caught chose came dealt dug drew dreamt drank drove ate
fell fed felt fought found flew forgot froze got gave went grew hung heard hid held kept knew laid led learnt left lent lit lost made met paid rode rang
rose ran saw sold sent sewed shook shot showed sang sat slept spoke spent stood stole stuck swept swam took taught tore told thought threw understood woke
wore won wrote`.split(/\s+/));
const notPast = new Set("need feed seed speed weed breed bleed indeed hundred exceed proceed succeed embed".split(" "));
const isPast = word => irregularPast.has(word) || (/^[a-z]{2,}ed$/.test(word) && !notPast.has(word));

const openBox = /\[\s*\]|[☐□◻▢]/u;
const doneBox = /^[^\p{L}\p{N}[]{0,5}\[x\]/u;
const asks = /[?？؟]|^[^\p{L}\p{N}]{0,5}(?:do|does|did|is|are|was|were|am|has|have|had|can|could|who|whom|whose|what|when|where|which|why|how|kya|kab|kaun|kahan|kyon|kyun|क्या|कब|कौन|कहां|क्यों)(?![\p{L}\p{M}])/u;

/**
 * The one thing a sentence may take from outside its line: the date the line stands under. That is
 * the note's title, or a line above it, holding a date and nothing else. The line must tell of
 * something that happened, without a question, an open box, a "not", a plan or another time. The
 * sentence must be the whole line, word for word and in order, with "on" and that one full date.
 */
function backedUnderDate(sentence, line) {
  if (!line.date) return false;
  const { dates, rest } = readDates(sentence);
  if (dates.length !== 1 || !sameDate(dates[0], line.date)) return false;
  const written = normalize(line.text);
  if (openBox.test(written) || asks.test(written) || negated(written) || namesOtherTime(written)) return false;
  // readDates leaves " ; " where the date was.
  const said = rest.replace(/(?<!\p{L})on\s+;/u, ";");
  const [from, to] = [sameWords(written.replace(doneBox, "")), sameWords(said)];
  // "Paid the rent" leaves out who did it.
  if (to[0] === "you" && from[0] !== "you" && isPast(from[0])) from.unshift("you");
  return from.slice(0, 3).some(isPast)
    && from.length === to.length && from.every((word, index) => word === to[index])
    && [...facts(written)].every(fact => fact === "today" || facts(said).has(fact))
    && !namesOtherTime(said) && backed(said, line);
}

/** The lines that back a sentence, or null. The question is never evidence. */
export function backing(sentence, cited) {
  if (cited.some(line => backed(sentence, line))) return cited;
  const dated = cited.find(line => backedUnderDate(sentence, line));
  // The date is shown with the line it came from, even if the model did not name that line.
  return dated ? [...new Set([...cited, dated.heading].filter(Boolean))] : null;
}

export const supported = (sentence, cited) => backing(sentence, cited) !== null;
