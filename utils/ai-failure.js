// Every AI refusal is a fixed status and a plain sentence. Nothing from the processor is passed on.
const failures = {
  "invalid-input": [400, "Check what you sent and try again."],
  "old-version": [400, "These terms changed. Reload and read them again."],
  "not-available": [403, "Margin isn't available for this account yet."],
  "consent-needed": [403, "Turn this on in Margin settings first."],
  "too-large": [413, "That is too large to send."],
  "wrong-type": [415, "Send a JPEG photo."],
  "used-up": [429, "Margin has reached today's limit. Try again after it resets."],
  busy: [429, "Margin is still working on your last request."],
  // Unlike "busy", this is about everyone's requests and not this person's.
  overloaded: [503, "Margin is busy right now. Please try again in a few seconds."],
  unusable: [502, "Margin could not read the reply. Please try again."],
  off: [503, "Margin is switched off right now."],
  unavailable: [503, "Margin is unavailable right now. Please try again."],
  timeout: [504, "Margin took too long. Please try again."],
};

export const RETRY_MS = 10000;
/** Refused only because other work is still running, so there will be room again soon. */
export const overloaded = (now = Date.now()) => new AiFailure("overloaded", { resetsAt: new Date(now + RETRY_MS).toISOString() });

export class AiFailure extends Error {
  constructor(status, extra = {}) {
    super(status);
    this.status = status;
    [this.code, this.text] = failures[status];
    this.extra = extra;
  }
}

export function sendFailure(res, failure, now = Date.now) {
  const { resetsAt } = failure.extra;
  if (resetsAt) res.set("Retry-After", String(Math.max(1, Math.ceil((Date.parse(resetsAt) - now()) / 1000))));
  return res.status(failure.code).json({ status: failure.status, message: failure.text, ...failure.extra });
}
