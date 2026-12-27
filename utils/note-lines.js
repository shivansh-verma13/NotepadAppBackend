export const MAX_LINE = 240;

// Offsets are UTF-16 positions in the stored content, so every quote is an exact slice of it.
function trimmed(content, start, end) {
  while (start < end && /\s/u.test(content[start])) start++;
  while (end > start && /\s/u.test(content[end - 1])) end--;
  return end > start ? { start, end, text: content.slice(start, end) } : null;
}

// A sentence that is still too long breaks at the last space, never inside a character.
function cut(content, start, end) {
  const parts = [];
  while (end - start > MAX_LINE) {
    // Looking back over the whole content would take seconds for a note without a single space.
    let at = start + content.slice(start, start + MAX_LINE + 1).lastIndexOf(" ");
    if (at <= start) {
      at = start + MAX_LINE;
      const code = content.charCodeAt(at - 1);
      if (code >= 0xd800 && code <= 0xdbff) at--;
    }
    parts.push([start, at]);
    start = at;
  }
  parts.push([start, end]);
  return parts;
}

function* sentences(content, line, start) {
  let from = start;
  // Starting only where a run of marks starts keeps a line of thousands of dots fast.
  for (const found of line.matchAll(/(?<![.!?।。！？])[.!?।。！？]+["'”’)\]]*(?=\s|$)/gu)) {
    const to = start + found.index + found[0].length;
    yield* cut(content, from, to);
    from = to;
  }
  if (from < start + line.length) yield* cut(content, from, start + line.length);
}

/** One line at a time, so a library of very many short lines is never held in memory. */
export function* linesOf(content) {
  for (const match of content.matchAll(/[^\r\n]+/g)) {
    const start = match.index;
    const end = start + match[0].length;
    for (const [a, b] of match[0].length <= MAX_LINE ? [[start, end]] : sentences(content, match[0], start)) {
      const line = trimmed(content, a, b);
      if (line) yield line;
    }
  }
}

export const splitLines = content => [...linesOf(content)];
