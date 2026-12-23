import { createHmac, timingSafeEqual } from "node:crypto";

export const TICKET_MS = 60 * 60 * 1000;

/**
 * Proof that this server wrote some words for one person. Without it the voice
 * would read out anything it was sent.
 */
export function createTickets(secret, now = Date.now) {
  let derived;
  const key = () => derived ??= createHmac("sha256", secret).update("margin-voice-ticket-v1").digest();
  const sign = (owner, expires, text) => createHmac("sha256", key()).update(JSON.stringify([owner.toLowerCase(), expires, text])).digest("hex");
  return {
    issue(owner, text) {
      const expires = now() + TICKET_MS;
      return `${expires}.${sign(owner, expires, text)}`;
    },
    valid(owner, text, ticket) {
      const match = typeof ticket === "string" && /^(\d{13})\.([a-f0-9]{64})$/.exec(ticket);
      if (!match || Number(match[1]) < now()) return false;
      return timingSafeEqual(Buffer.from(match[2], "hex"), Buffer.from(sign(owner, Number(match[1]), text), "hex"));
    },
  };
}
