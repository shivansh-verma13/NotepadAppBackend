import { createHmac } from "node:crypto";
import { claim, sharedStore } from "./rate-limit.js";
import { clientAddress } from "./client-address.js";

const verifyUrl = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const FAILURES_BEFORE_CHECK = 5;
// Higher than for one username, because an office or a family can share one address.
export const ADDRESS_FAILURES_BEFORE_CHECK = 10;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ADDRESSES = 10000;
// How long an outage of the check is believed before it is tried again.
const OUTAGE_MS = 60 * 1000;
// One slow or lost call is not an outage. This many in a row are, each begun after the last one failed.
const FAILURES_FOR_OUTAGE = 3;
const timeoutMS = 3000;

const refusal = (status, code, message) => ({ status, body: { status: code, message } });
export const checkRequired = () => refusal(403, "turnstile-required", "Complete the browser check, then try again.");
const failed = () => refusal(403, "turnstile-failed", "The browser check did not pass. Try it again.");
const unavailable = () => refusal(503, "turnstile-unavailable", "The browser check is unavailable. Try again shortly.");
// The visitor cannot fix these, so they are not reported as a failed check.
const ourFault = ["missing-input-secret", "invalid-input-secret", "bad-request", "internal-error"];

/**
 * Failed sign-ins per address, in this process only: a hint that costs no database call.
 * The shared limit on attempts per address still holds across servers and restarts.
 */
function createAddressCount(now) {
  let window;
  let counts = new Map();
  const current = () => {
    const time = Math.floor(now() / WINDOW_MS);
    if (time !== window) {
      window = time;
      counts = new Map();
    }
    return counts;
  };
  // With no room to count a new address, ask it for the check.
  const full = key => (current().get(key) ?? (counts.size >= MAX_ADDRESSES ? Infinity : 0)) >= ADDRESS_FAILURES_BEFORE_CHECK;
  return {
    full,
    /** Counts one attempt and returns how to take it back, or null when there is none left. */
    take(key) {
      if (full(key)) return null;
      const mine = counts;
      mine.set(key, (mine.get(key) ?? 0) + 1);
      return () => {
        if (mine.get(key) > 1) mine.set(key, mine.get(key) - 1);
        else mine.delete(key);
      };
    },
  };
}

export function createTurnstile({ secret, origins, limitSecret, fetchRequest = fetch, now = Date.now, store = sharedStore, confirmMs = 2000 }) {
  const hostnames = new Set(origins.map(origin => new URL(origin).hostname));
  const addresses = createAddressCount(now);
  let downUntil = 0;
  let heardAt = -Infinity;
  let failures = 0;
  let probing = false;

  /** False while the check cannot be made. Sign-in then goes on without it, within its other limits. */
  const available = () => now() >= downUntil;

  /** The service's own answer about a token, or null if there was none to be had. */
  async function askService(fields) {
    const failuresBefore = failures;
    let result = null;
    try {
      const response = await fetchRequest(verifyUrl, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret, ...fields }),
      });
      if (response.ok) result = await response.json();
    } catch {
      console.warn("Turnstile could not be reached");
    }
    if (result?.success !== true && result?.["error-codes"]?.some(code => ourFault.includes(code))) {
      console.warn("Turnstile rejected this server's request; check NOTES_TURNSTILE_SECRET");
      result = null;
    }
    heardAt = now();
    if (result) {
      failures = 0;
      downUntil = 0;
      return result;
    }
    // Calls that were under way together fail together, so they count once.
    if (failures === failuresBefore && failures < FAILURES_FOR_OUTAGE) failures++;
    if (failures >= FAILURES_FOR_OUTAGE) downUntil = heardAt + OUTAGE_MS;
    // Find out soon whether it is a real outage, without waiting for more people to be refused.
    else setTimeout(probe, confirmMs).unref();
    return null;
  }

  /**
   * People cannot send a token while the service is down, so nothing would show that it is.
   * Whenever a check is asked for, find out at most once a minute, without making anyone wait.
   */
  function probe() {
    const unsure = failures > 0 && failures < FAILURES_FOR_OUTAGE;
    if (probing || (!unsure && now() - heardAt < OUTAGE_MS)) return;
    probing = true;
    askService({ response: "is-the-service-up" }).finally(() => { probing = false; });
  }

  /** null when the token is good, otherwise the reply to send. Each token works once. */
  async function verify(req, token, action) {
    if (token === undefined || token === "") return checkRequired();
    // Odd characters could make the service report an error, which would look like an outage.
    if (typeof token !== "string" || !/^[\x21-\x7e]{1,2048}$/.test(token)) return failed();
    const result = await askService({ response: token, remoteip: req.notesClientIP || req.socket.remoteAddress });
    if (!result) return unavailable();
    // A token made for another site or another form is refused.
    return result.success === true && hostnames.has(result.hostname) && result.action === action ? null : failed();
  }

  /**
   * Decides whether a sign-in needs the check: after five failures for the username (counted
   * across servers), after ten from the address, or while password work is `crowded`. Counts are
   * taken before the password is compared, so guesses sent together cannot slip past them, and
   * they are the same whether or not the username exists.
   */
  async function loginAttempt(req, username, token, { crowded = false } = {}) {
    const time = now();
    const window = Math.floor(time / WINDOW_MS);
    const key = createHmac("sha256", limitSecret).update(username).digest("hex");
    const taken = [];
    let collection;
    /** Takes one of the attempts a username may make unchecked. */
    const free = async name => {
      const id = `${name}:${window}:${key}`;
      try {
        collection ??= await store();
        if (!collection || !await claim(collection, id, FAILURES_BEFORE_CHECK, (window + 1) * WINDOW_MS)) return null;
        taken.push(() => collection.updateOne({ _id: id, count: { $gt: 0 } }, { $inc: { count: -1 } }, { timeoutMS }));
        return (await collection.findOne({ _id: id }, { timeoutMS }))?.count ?? FAILURES_BEFORE_CHECK;
      } catch {
        // Without a count, ask for the check.
        console.warn("Sign-in failures could not be counted");
        return null;
      }
    };
    /** For a correct password, or when no password was compared. */
    const giveBack = async () => {
      for (const undo of taken.splice(0)) {
        try { await undo(); }
        catch { console.warn("A sign-in attempt could not be given back"); }
      }
    };

    const count = await free("login-fail");
    const address = clientAddress(req);
    const returnAddress = addresses.take(address);
    if (returnAddress) taken.push(returnAddress);
    let checked = false;
    if (count === null || !returnAddress || crowded) {
      let refused;
      if (available()) {
        refused = await verify(req, token, "sign-in");
        checked = !refused;
        if (refused?.body.status === "turnstile-required") probe();
      }
      // During an outage a username gets five more unchecked attempts in each window, so its
      // owner is not shut out and the number of guesses still has an end.
      if (!checked && (available() || (count === null && await free("login-outage") === null))) {
        await giveBack();
        return { refused: refused ?? unavailable() };
      }
    }
    return { checked, giveBack, checkNext: count === null || count >= FAILURES_BEFORE_CHECK || addresses.full(address) };
  }

  return { verify, loginAttempt, available, probe, addressNeedsCheck: req => addresses.full(clientAddress(req)) };
}
