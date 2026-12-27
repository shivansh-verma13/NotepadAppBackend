import { linesOf } from "./note-lines.js";
import { normalize } from "./note-words.js";

// Short and full day and month names count as the same thing.
const days = ["monday mon", "tuesday tue tues", "wednesday wed", "thursday thu thur thurs", "friday fri", "saturday sat", "sunday sun"];
const months = ["january jan", "february feb", "march mar", "april apr", "may", "june jun", "july jul", "august aug", "september sep sept",
  "october oct", "november nov", "december dec"];
const table = groups => Object.fromEntries(groups.flatMap(group => group.split(" ").map(name => [name, group.split(" ")[0]])));
export const dayNames = table(days);
export const monthNames = table(months);

const day = `(?:${Object.keys(dayNames).join("|")})`;
const month = `(${Object.keys(monthNames).join("|")})`;
const nth = "(\\d{1,2})(?:st|nd|rd|th)?";
// Every gap has a fixed limit, so no text can make these slow.
const datePattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:(?:${day}),?\\s{1,3})?(?:${[
  `${nth}(?:\\s{1,3}of)?[\\s-]{1,3}${month}\\.?(?:[\\s,-]{1,3}(\\d{4}))?`,
  `${month}\\.?\\s{1,3}${nth}(?:,?\\s{1,3}(\\d{4}))?`,
  "(\\d{4})-(\\d{1,2})-(\\d{1,2})",
  "(\\d{1,2})(?<sign>[/.-])(\\d{1,2})\\k<sign>(\\d{4}|\\d{2})",
].join("|")})(?![\\p{L}\\p{N}])`, "gu");

const monthNumber = name => months.findIndex(group => group.split(" ").includes(name)) + 1;

/** Full dates in a text, and what is left of it. 3/4/2026 could be March or April, so it only equals itself. */
export function readDates(text) {
  const value = normalize(text);
  const dates = [];
  const rest = value.replace(datePattern, (found, d1, m1, y1, m2, d2, y2, y3, m3, d3, a, _sign, b, y4) => {
    const weekday = dayNames[found.match(/^[a-z]+/)?.[0]];
    if (a) {
      const [first, second] = [Number(a), Number(b)];
      if (first <= 12 && second <= 12 && first !== second) dates.push({ written: `${first}/${second}/${Number(y4)}`, weekday });
      else dates.push({ day: Math.max(first, second), month: Math.min(first, second), year: Number(y4.length === 2 ? `20${y4}` : y4), weekday });
    } else {
      const year = y1 ?? y2 ?? y3;
      dates.push({ day: Number(d1 ?? d2 ?? d3), month: m3 ? Number(m3) : monthNumber(m1 ?? m2), year: year && Number(year), weekday });
    }
    return " ; ";
  });
  return { dates, rest };
}

/** True if the first date says nothing that the second does not. */
export const sameDate = (said, known) => said.written === known.written && said.day === known.day && said.month === known.month
  && (said.year === undefined || said.year === known.year) && (said.weekday === undefined || said.weekday === known.weekday);

const headingWords = new Set("date dated day diary journal log entry note notes today".split(" "));

/** The date, if that is all the text holds: "Tue, 4 March 2025" or "Diary 4/3/25", but not "Rent due 4 March". */
export function onlyDate(text) {
  if (text.length > 60) return null;
  const { dates, rest } = readDates(text);
  if (dates.length !== 1) return null;
  const [date] = dates;
  for (const word of rest.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) {
    if (Object.hasOwn(dayNames, word) && date.weekday === undefined) date.weekday = dayNames[word];
    else if (!headingWords.has(word)) return null;
  }
  return date;
}

// A line with one of these did not simply happen on the day it was written under. First the names of
// other days, then words of a plan or of doubt.
const otherDays = `tomorrow yesterday next last kal parso parson agle agla agli pichle pichla pichli
somvar somwar mangalvar mangalwar budhvar budhwar guruvar guruwar shukravar shukrawar shanivar shaniwar ravivar raviwar itvar itwar
कल परसों अगले अगला अगली पिछले पिछला पिछली सोमवार मंगलवार बुधवार गुरुवार शुक्रवार शनिवार रविवार इतवार
जनवरी फरवरी मार्च अप्रैल मई जून जुलाई अगस्त सितंबर सितम्बर अक्टूबर अक्तूबर नवंबर नवम्बर दिसंबर दिसम्बर`;
const notYet = `ago later soon someday earlier recently previous previously past future upcoming eventually
week weeks weekend fortnight month months year years before after until till since due pending
will shall should must need needs going gonna plan plans planning planned remind remember todo would could might if unless
want wants wanted hope hopes hoping wish maybe perhaps probably possibly consider considering thinking supposed
pehle pahle baad tak shayad पहले बाद तक शायद`;
const alone = words => `(?<![\\p{L}\\p{M}\\p{N}])(?:${words})(?![\\p{L}\\p{M}\\p{N}])`;
const dayWords = [...otherDays.split(/\s+/).map(normalize), ...Object.keys(dayNames), ...Object.keys(monthNames)].join("|");
const otherTime = new RegExp(`${alone(dayWords)}|${alone(notYet.split(/\s+/).map(normalize).join("|"))}|${alone("(?:have|has|had|got)\\s{1,3}to")}|^\\P{L}{0,5}to\\s`, "u");
// Dates with a part missing: 5/3, the 5th, in 2019, or 5-3 and 2019 on a line of their own.
const partDate = new RegExp(`(?<![\\d/])\\d{1,2}/\\d{1,2}(?![\\d/])|${alone("\\d{1,2}(?:st|nd|rd|th)|in\\s{1,3}(?:19|20)\\d\\d")}|^\\P{L}{0,5}(?:\\d{1,2}[.-]\\d{1,2}|(?:19|20)\\d\\d)[^\\p{L}\\p{N}]{0,5}$`, "u");

// Only a line with a digit can hold a date, and the shortest is "1 may".
const hasDate = value => value.length > 4 && /\d/.test(value) && readDates(value).dates.length > 0;
const otherTimeIn = value => otherTime.test(value) || (/\d/.test(value) && partDate.test(value));
export const namesOtherTime = text => {
  const value = normalize(text);
  return otherTimeIn(value) || hasDate(value);
};

const startsWithTime = new RegExp(`^[^\\p{L}\\p{N}]{0,5}(?:(?:\\d{1,2}\\s{1,3})?${alone(dayWords)}|(?:day|week)\\s{1,3}\\d|\\d{1,2}[/.-]\\d)`, "u");
const titled = /^\s*#|[:：]\s*$/u;
const blank = /\n\s*\n|\r\s*\r/;
// "From my old diary", with its lines straight below it. A sentence or a list item is not a heading.
const looksLikeHeading = text => text.length <= 60 && !/^[-*•[]|[.!?।,;]$/u.test(text);

function* withGaps(content) {
  let before = 0;
  for (const line of linesOf(content)) {
    yield { ...line, gap: blank.test(content.slice(before, line.start)) };
    before = line.end;
  }
}

/**
 * Every line of a note, with `under`, the line above it that dates it, and `date`, that date when it
 * is certain. It is certain only below a title or line that is a date and nothing else, and only
 * until a line names another time or a plan, or starts a new part of the note. One line at a time,
 * so that the caller can stop for others.
 */
export function* datesAbove(title, content) {
  let under = null;
  let date = onlyDate(title);
  let fresh = true; // Nothing has been written under this date yet.
  let index = 0;
  const lines = withGaps(content);
  let { value: line } = lines.next();
  while (line) {
    const { value: next } = lines.next();
    const value = normalize(line.text);
    const dated = hasDate(value);
    const own = dated ? onlyDate(value) : null;
    const newPart = titled.test(value) || (!fresh && line.gap && next && !next.gap && looksLikeHeading(value));
    if (!own && newPart) date = null;
    yield { start: line.start, end: line.end, under, date };
    if (own || dated || otherTimeIn(value)) date = own;
    if (own || (dated && index === 0) || startsWithTime.test(value)) under = index;
    else if (newPart) under = null;
    fresh = Boolean(own);
    index++;
    line = next;
  }
}
