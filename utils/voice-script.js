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
const MAX_TITLE_CHARS = 80;
const MAX_PARTS = 10;
const CLOSERS = ["Yeah, that's from your note", "Yeah... so that's from your note", "Yeah, um, that's from your note"];

// Braces and backslashes are the voice service's own control marks, so note text never carries them.
const clean = text => String(text).replace(/https?:\/\/\S+/g, "a link").replace(/[{}\\]/g, " ")
  .replace(/^\s*(?:[-*•]|\[[ xX]?\])\s*/, "").replace(/\s+/g, " ").trim();
const ended = text => /[.!?…।]["”’)]?$/.test(text) ? text : text + ".";

// Long lines break at a space, never inside a word where one can be helped.
function pieces(text) {
  const parts = [];
  while (text.length > MAX_SPEECH_CHARS) {
    let at = text.lastIndexOf(" ", MAX_SPEECH_CHARS);
    if (at <= 0) at = MAX_SPEECH_CHARS;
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
  return end ? [...facts, end] : facts;
}
