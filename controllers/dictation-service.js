// One short piece of a spoken note. The sound is held in memory for this request only.
export const SAMPLE_RATE = 16000;
export const MAX_PIECE_SECONDS = 30;
const HEADER = 44;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
export const MAX_AUDIO_BYTES = HEADER + MAX_PIECE_SECONDS * BYTES_PER_SECOND;

/**
 * How long a piece lasts, or null if it is not the one kind of sound accepted: a plain
 * 16 kHz, 16-bit, one-channel WAV. Its length then follows from its size, so the cost is
 * known before anything is sent.
 */
export function wavSeconds(data) {
  if (!Buffer.isBuffer(data) || data.length <= HEADER || data.length > MAX_AUDIO_BYTES) return null;
  const size = data.length - HEADER;
  const tag = (at, value) => data.toString("latin1", at, at + 4) === value;
  const fine = tag(0, "RIFF") && data.readUInt32LE(4) === data.length - 8 && tag(8, "WAVE")
    && tag(12, "fmt ") && data.readUInt32LE(16) === 16 && data.readUInt16LE(20) === 1 && data.readUInt16LE(22) === 1
    && data.readUInt32LE(24) === SAMPLE_RATE && data.readUInt32LE(28) === BYTES_PER_SECOND
    && data.readUInt16LE(32) === 2 && data.readUInt16LE(34) === 16
    && tag(36, "data") && data.readUInt32LE(40) === size && size % 2 === 0;
  return fine ? size / BYTES_PER_SECOND : null;
}

export async function transcribe({ audio, seconds, meter, model }) {
  const heard = await meter.call({ model, audio, seconds });
  return { status: "heard", text: heard.replace(/\s+/g, " ").trim().slice(0, 4000) };
}
