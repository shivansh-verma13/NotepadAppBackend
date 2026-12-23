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
    let at = content.lastIndexOf(" ", start + MAX_LINE);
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

export function splitLines(content) {
  const lines = [];
  const add = (start, end) => {
    const line = trimmed(content, start, end);
    if (line) lines.push(line);
  };
  for (const match of content.matchAll(/[^\r\n]+/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (match[0].length <= MAX_LINE) {
      add(start, end);
      continue;
    }
    let from = start;
    // Starting only where a run of marks starts keeps a line of thousands of dots fast.
    const sentenceEnds = [...match[0].matchAll(/(?<![.!?।。！？])[.!?।。！？]+["'”’)\]]*(?=\s|$)/gu)].map(found => start + found.index + found[0].length);
    for (const to of [...sentenceEnds, end]) {
      if (to <= from) continue;
      for (const [a, b] of cut(content, from, to)) add(a, b);
      from = to;
    }
  }
  return lines;
}
