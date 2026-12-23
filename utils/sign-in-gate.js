import { passwordRoom, passwordsBusy, passwordsWaiting } from "./password.js";
import { uncount } from "./rate-limit.js";
import { checkRequired } from "./turnstile.js";

// Sign-ins that may be on their way at once without the browser check. The rest of the nine
// places are for people who passed it, so nobody can fill them all from many addresses.
export const UNCHECKED_AT_ONCE = 3;
let unchecked = 0;

const mustCheck = res => {
  const { status, body } = checkRequired();
  return res.status(status).json(body);
};

/**
 * Runs before a sign-in is counted or looked up, so what it refuses costs no database call and
 * none of the address's attempts. On a quiet server it lets everyone through. Under pressure it
 * asks for the browser check, and those who pass go ahead of those who did not.
 */
export function signInGate(req, res, next) {
  if (!passwordRoom(req)) return passwordsBusy(res);
  const turnstile = req.app.locals.turnstile;
  // Without a working check, everyone shares every place, first come first served.
  if (!turnstile?.available()) return next();
  const crowded = unchecked >= UNCHECKED_AT_ONCE || passwordsWaiting() >= UNCHECKED_AT_ONCE;
  if ((crowded || turnstile.addressNeedsCheck(req)) && !req.body?.turnstileToken) {
    turnstile.probe();
    return mustCheck(res);
  }
  if (crowded) {
    res.locals.crowded = true;
    return next();
  }
  // Whoever has already gone would never give their place back.
  const { socket } = req;
  if (res.destroyed || socket.destroyed) return undefined;
  unchecked++;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    unchecked--;
    res.off("close", release);
    socket.off("close", release);
  };
  res.once("close", release);
  // A reply still waiting behind another on the same connection never closes by itself.
  socket.once("close", release);
  return next();
}

/** The reply when the queue refused a sign-in: the check, if passing it would get them a place. */
export async function signInRefused(req, res, checked) {
  if (checked || !req.app.locals.turnstile?.available() || !passwordRoom(req)) return passwordsBusy(res);
  await uncount(req);
  return mustCheck(res);
}
