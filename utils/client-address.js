import { isIP } from "node:net";

/**
 * The rate-limit identity of an address. One IPv6 customer usually holds a whole
 * /64, so IPv6 is counted per /64; IPv4-mapped addresses count as their IPv4.
 */
export function addressKey(address) {
  const value = String(address ?? "").split("%")[0].toLowerCase();
  if (isIP(value) !== 6) return value || "unknown";
  // A trailing dotted quad becomes two ordinary groups.
  const hex = value.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_all, a, b, c, d) =>
    `${((Number(a) << 8) | Number(b)).toString(16)}:${((Number(c) << 8) | Number(d)).toString(16)}`);
  const [head, tail] = hex.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = (tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right])
    .map(group => parseInt(group, 16));
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  }
  return `${groups.slice(0, 4).map(group => group.toString(16)).join(":")}::/64`;
}

export const clientAddress = req => addressKey(req.notesClientIP || req.socket.remoteAddress);
