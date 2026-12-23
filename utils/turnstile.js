import { createHmac } from "node:crypto";
import { claim, sharedStore } from "./rate-limit.js";
import { clientAddress } from "./client-address.js";

const verifyUrl = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const FAILURES_BEFORE_CHECK = 5;
const WINDOW_MS = 15 * 60 * 1000;
const timeoutMS = 3000;

const refusal = (status, code, message) => ({ status, body: { status: code, message } });
const required = () => refusal(403, "turnstile-required", "Complete the browser check, then try again.");
const failed = () => refusal(403, "turnstile-failed", "The browser check did not pass. Try it again.");
const unavailable = () => refusal(503, "turnstile-unavailable", "The browser check is unavailable. Try again shortly.");
// The visitor cannot fix these, so they are not reported as a failed check.
const ourFault = ["missing-input-secret", "invalid-input-secret", "bad-request", "internal-error"];

export function createTurnstile({ secret, origins, limitSecret, fetchRequest = fetch, now = Date.now, store = sharedStore }) {
  const hostnames = new Set(origins.map(origin => new URL(origin).hostname));

  /** null when the token is good, otherwise the reply to send. Each token works once. */
  async function verify(req, token, action) {
    if (token === undefined || token === "") return required();
    if (typeof token !== "string" || token.length > 2048) return failed();
    let result;
    try {
      const response = await fetchRequest(verifyUrl, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret, response: token, remoteip: req.notesClientIP || req.socket.remoteAddress }),
      });
      if (!response.ok) return unavailable();
      result = await response.json();
    } catch {
      console.warn("Turnstile could not be reached");
      return unavailable();
    }
    if (result?.success !== true) {
      if (result?.["error-codes"]?.some(code => ourFault.includes(code))) {
        console.warn("Turnstile rejected this server's request; check NOTES_TURNSTILE_SECRET");
        return unavailable();
      }
      return failed();
    }
    // A token made for another site or another form is refused.
    return hostnames.has(result.hostname) && result.action === action ? null : failed();
  }

  /**
   * Counts attempts per username across servers. The first five failures in a window need
   * no check; after that every attempt does. The count is taken before the password is
   * compared, so guesses sent together cannot slip past it.
   */
  async function loginAttempt(req, username, token) {
    const time = now();
    const window = Math.floor(time / WINDOW_MS);
    const key = createHmac("sha256", limitSecret).update(username).digest("hex");
    const id = `login-fail:${window}:${key}`;
    let collection;
    let free = false;
    let count = FAILURES_BEFORE_CHECK;
    try {
      collection = await store();
      if (collection) {
        free = await claim(collection, id, FAILURES_BEFORE_CHECK, (window + 1) * WINDOW_MS);
        if (free) count = (await collection.findOne({ _id: id }, { timeoutMS }))?.count ?? count;
      }
    } catch {
      // Without a count, ask for the check.
      console.warn("Sign-in failures could not be counted");
    }
    if (!free) {
      const refused = await verify(req, token, "sign-in");
      if (refused) return { refused };
    }
    return {
      checkNext: !free || count >= FAILURES_BEFORE_CHECK,
      /** For a correct password, or when no password was compared. */
      async giveBack() {
        if (!free) return;
        try { await collection.updateOne({ _id: id, count: { $gt: 0 } }, { $inc: { count: -1 } }, { timeoutMS }); }
        catch { console.warn("A sign-in attempt could not be given back"); }
      },
    };
  }

  return { verify, loginAttempt };
}
