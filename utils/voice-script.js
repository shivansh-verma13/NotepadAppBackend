// What Margin's voice says around an answer. The frontend keeps the same lines by the same ids
// (src/helpers/spoken.js) for its own fallback voice.
export const PHRASES = Object.freeze({
  "searching-1": "Sure... um, give me a second, let me go through your notes.",
  "searching-2": "Okay... um, let me have a look through your notes.",
  "searching-3": "Sure thing... give me a moment with your notes.",
  "lead-1": "Okay, so... right, here it is.",
  "lead-2": "Alright... um, here's what I found.",
  "lead-3": "Right... so, here we go.",
  "not-found-1": "Hmm... I had a good look, but I couldn't find that in your notes.",
  "not-found-2": "Hmm... um, I did look, but I couldn't find that in your notes.",
});

export const MAX_SPEECH_CHARS = 600;
// Speech takes about as long to make as to play, so each part is kept short.
export const SPEECH_PART_CHARS = 100;
const MIN_PART_CHARS = 30;
const MAX_TITLE_CHARS = 80;
const MAX_PARTS = 24;
const CLOSERS = ["Yeah, that's from your note", "Yeah... so that's from your note", "Yeah, um, that's from your note"];

// Braces and backslashes are the voice service's own control marks, so note text never carries them.
const clean = text => String(text).replace(/https?:\/\/\S+/g, "a link").replace(/[{}\\]/g, " ")
  .replace(/^\s*(?:[-*•]|\[[ xX]?\])\s*/, "").replace(/\s+/g, " ").trim();
const ended = text => /[.!?…।]["”’)]?$/.test(text) ? text : text + ".";

const MONTH = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/;
const WEEKDAY = /^(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|satur|sat|sun)(?:day)?$/;
const UNIT = /^(?:a\.?m|p\.?m|o'clock|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|hundred|thousand|lakhs?|crores?|million|billion|rupees?|dollars?|euros?|pounds?|percent|per|kg|km|cm|mm|gb|mb)$/;
const CURRENCY = /^(?:₹|\$|€|£|rs|inr|usd)$/;
const FILLER = /^(?:um|uh|er|hmm|so|okay|alright|right|yeah|sure|well)(?:,|\.\.\.|…)$/i;
const SHORTENED = /^(?:dr|mr|mrs|ms|st|no|rs|vs|e\.g|i\.e)\.$/i;
const RANGE = /^(?:to|-|–|—)$/;
const bare = word => word.toLowerCase().replace(/^[^\p{L}\p{N}₹$€£–—-]+|[^\p{L}\p{N}₹$€£–—-]+$/gu, "");

// True where a break would cut a date, time, amount, number or filler in two.
function joined(left, right) {
  const a = bare(left);
  const b = bare(right);
  const number = /\d/;
  if (FILLER.test(left) || SHORTENED.test(left)) return true;
  if (number.test(a)) return number.test(b) || UNIT.test(b) || MONTH.test(b) || RANGE.test(b) || b === "of";
  if (number.test(b)) return MONTH.test(a) || WEEKDAY.test(a) || CURRENCY.test(a) || RANGE.test(a);
  return (WEEKDAY.test(a) || a === "of") && MONTH.test(b);
}

// Where to end the first part: after a sentence, then a clause, then any space.
function breakAt(text) {
  const words = text.split(" ");
  const breaks = [];
  let at = -1;
  for (let index = 0; index < words.length - 1; index++) {
    at += words[index].length + 1;
    if (at > MAX_SPEECH_CHARS) break;
    if (joined(words[index], words[index + 1])) continue;
    const rank = /[.!?…।]["”’)]?$/.test(words[index]) ? 3 : /[,;:—–]["”’)]?$/.test(words[index]) ? 2 : 1;
    breaks.push({ at, rank });
  }
  const fits = breaks.filter(point => point.at <= SPEECH_PART_CHARS);
  for (const rank of [3, 2]) {
    const best = fits.findLast(point => point.rank === rank && point.at >= MIN_PART_CHARS);
    if (best) return best.at;
  }
  // Something that cannot be cut may run long, up to what one request may carry.
  const best = fits.at(-1) ?? breaks[0];
  if (best) return best.at;
  if (text.length <= MAX_SPEECH_CHARS) return text.length;
  const space = text.lastIndexOf(" ", MAX_SPEECH_CHARS);
  return space > 0 ? space : MAX_SPEECH_CHARS;
}

function pieces(text) {
  const parts = [];
  while (text.length > SPEECH_PART_CHARS) {
    const at = breakAt(text);
    parts.push(text.slice(0, at).trim());
    text = text.slice(at).trim();
  }
  if (text) parts.push(text);
  return parts;
}

function closer(sources, variant) {
  const titles = [...new Set(sources.map(source => clean(source.title ?? "").slice(0, MAX_TITLE_CHARS).trim()).filter(Boolean))];
  if (!titles.length) return "";
  if (titles.length > 2) return `Yeah, that's from ${titles.length} of your notes.`;
  if (titles.length === 2) return ended(`Yeah, that's from your notes, ${titles[0]}, and ${titles[1]}`);
  return ended(`${CLOSERS[variant % CLOSERS.length]}, ${titles[0]}`);
}

/** The words to be spoken for an answered question: its sentences as checked, then where they came from. */
export function answerSpeech({ sentences, sources }, variant = 0) {
  const facts = sentences.map(sentence => clean(sentence.text)).filter(Boolean).flatMap(text => pieces(ended(text))).slice(0, MAX_PARTS);
  const end = closer(sources, variant);
  return [...facts, ...pieces(end)];
}
