const colors = ["#205c49", "#214f91", "#8f323d", "#6e4486", "#8a531f"];
const marks = ["bold", "italic", "underline"];
const keys = new Set(["start", "end", ...marks, "color"]);
const maxSpans = 1000;
const spanBytes = 5; // Two uint16 offsets and one byte for the marks and palette color.
export const maxFormattingLength = Math.ceil(maxSpans * spanBytes / 3) * 4;

function splitsCharacter(content, offset) {
  const left = content.charCodeAt(offset - 1);
  const right = content.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

export function encodeFormatting(ranges, content) {
  if (ranges === undefined) return undefined;
  if (!Array.isArray(ranges) || ranges.length > maxSpans) return null;

  const data = Buffer.alloc(ranges.length * spanBytes);
  let offset = 0;
  let previousEnd = 0;
  for (const range of ranges) {
    if (!range || typeof range !== "object" || Array.isArray(range)
      || Object.keys(range).some(key => !keys.has(key))) return null;

    const { start, end, color } = range;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < previousEnd || end <= start || end > content.length
      || splitsCharacter(content, start) || splitsCharacter(content, end)) return null;

    const colorIndex = color === undefined ? 0 : colors.indexOf(color) + 1;
    if ((color !== undefined && colorIndex === 0)
      || marks.some(mark => Object.hasOwn(range, mark) && range[mark] !== true)) return null;
    const style = marks.reduce((bits, mark, index) => bits | ((range[mark] === true ? 1 : 0) << index), colorIndex << 3);
    if (style === 0) return null;

    // Canonicalize adjacent equivalent spans, including for create retry hashes.
    if (offset > 0 && start === previousEnd && style === data[offset - 1]) {
      data.writeUInt16BE(end, offset - 3);
    } else {
      data.writeUInt16BE(start, offset);
      data.writeUInt16BE(end, offset + 2);
      data[offset + 4] = style;
      offset += spanBytes;
    }
    previousEnd = end;
  }
  return data.subarray(0, offset).toString("base64");
}

export function decodeFormatting(encoded) {
  if (!encoded || encoded.length > maxFormattingLength) return [];
  const data = Buffer.from(encoded, "base64");
  if (data.length % spanBytes !== 0) return [];
  const ranges = [];
  for (let offset = 0; offset < data.length; offset += spanBytes) {
    const range = { start: data.readUInt16BE(offset), end: data.readUInt16BE(offset + 2) };
    const style = data[offset + 4];
    for (const [index, mark] of marks.entries()) {
      if (style & (1 << index)) range[mark] = true;
    }
    const color = colors[(style >> 3) - 1];
    if (color) range.color = color;
    ranges.push(range);
  }
  return ranges;
}
