import { AiFailure } from "../utils/ai-failure.js";
import { usedUp } from "../utils/fair-share.js";
import { neuronsFor, ProviderRejected } from "./workers-ai.js";

export const CALL_TIMEOUT_MS = 20000;
// Worst-case neurons claimed before the first call of a request.
export const RESERVED_NEURONS = Object.freeze({ ask: 70, photo: 80, tidy: 120, dictate: 24 });

/** One request's model calls: claim before the first, correct the cost afterwards. */
export function createMeter({ adapter, quota, owner, feature, timeoutMs = CALL_TIMEOUT_MS }) {
  const reserved = RESERVED_NEURONS[feature];
  let claim;
  let neurons = 0;
  let unknown = false;
  let rejected = false;
  // With an unreported call, never charge less than what was claimed.
  const cost = () => Math.ceil(unknown ? Math.max(reserved, neurons) : neurons);

  return {
    async call({ model, timeout = timeoutMs, ...request }) {
      claim ??= await quota.reserve(owner, feature, reserved);
      const controller = new AbortController();
      let timer;
      // Stop waiting even if the adapter ignores the signal.
      const expired = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new AiFailure("timeout"));
        }, Math.min(timeout, timeoutMs));
      });
      rejected = false;
      try {
        const reply = await Promise.race([adapter.run({ model, ...request, signal: controller.signal }), expired]);
        const used = neuronsFor(model, reply?.usage);
        if (used === null) unknown = true;
        else neurons += used;
        return reply?.text ?? "";
      } catch (error) {
        // A refusal costs nothing. Anything else may have done the work, so keep the full charge.
        if (error instanceof ProviderRejected) rejected = true;
        else unknown = true;
        // Said as our own limit, which names no one else. It starts again at midnight UTC.
        if (error.dailyLimit) throw usedUp("everyone", new Date((Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000).toISOString());
        throw new AiFailure(controller.signal.aborted ? "timeout" : "unusable");
      } finally {
        clearTimeout(timer);
      }
    },
    get claim() { return claim; },
    get neurons() { return claim ? cost() : 0; },
    async settle({ failed = false } = {}) {
      // A request that ended without an answer does not count against the person either.
      // What it cost still counts towards their share, so failing is not free to repeat.
      await claim?.settle(cost(), { refund: rejected || failed });
    },
  };
}

export function parseModelJson(text) {
  const body = String(text).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const value = JSON.parse(body);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* handled below */ }
  throw new AiFailure("unusable");
}
