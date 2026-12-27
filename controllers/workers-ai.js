// The only file that knows the processor's request and reply format.
// Checked against its published input and output schemas; not yet proven by a live call.
const maxResponseBytes = 64_000;

// Neurons per million tokens. Only models on these lists can be configured.
export const TEXT_MODELS = Object.freeze({
  "@cf/google/gemma-4-26b-a4b-it": { input: 9091, output: 27273, chat: true },
  "@cf/ibm-granite/granite-4.0-h-micro": { input: 1542, output: 10158, chat: false },
});
export const VISION_MODELS = Object.freeze({
  "@cf/google/gemma-4-26b-a4b-it": TEXT_MODELS["@cf/google/gemma-4-26b-a4b-it"],
});
export const DEFAULT_MODEL = "@cf/google/gemma-4-26b-a4b-it";
// Speech is priced by the minute of sound, not by tokens.
export const SPEECH_MODEL = "@cf/openai/whisper-large-v3-turbo";
export const SPEECH_NEURONS_PER_MINUTE = 46.63;

// The processor refused the request, so it did no work and there is nothing to pay.
export class ProviderRejected extends Error {
  constructor({ dailyLimit = false } = {}) {
    super("Processing rejected");
    // The account's free use for the day is gone, so trying again today will not help.
    this.dailyLimit = dailyLimit;
  }
}

// A 429 also means "too busy just now", so the error inside says which it is.
async function outOfDailyUse(response) {
  if (response.status !== 429 || !response.body) return false;
  try {
    const { errors } = await boundedJson(response);
    return errors.some(error => error?.code === 3036 || error?.code === 4006 || /daily free allocation/i.test(error?.message));
  } catch { return false; }
}

export function neuronsFor(model, usage) {
  if (model === SPEECH_MODEL) return usage?.seconds > 0 ? usage.seconds / 60 * SPEECH_NEURONS_PER_MINUTE : null;
  const rate = TEXT_MODELS[model] ?? VISION_MODELS[model];
  if (!rate || !usage) return null;
  return (usage.input * rate.input + usage.output * rate.output) / 1_000_000;
}

export function buildRequest(model, { system, text, image, audio, maxTokens }) {
  if (model === SPEECH_MODEL) {
    // Skipping silence and not building on earlier text both keep it from inventing words.
    return { audio: audio.toString("base64"), task: "transcribe", vad_filter: true, condition_on_previous_text: false };
  }
  const content = image
    ? [{ type: "text", text }, { type: "image_url", image_url: { url: `data:image/jpeg;base64,${image.toString("base64")}` } }]
    : text;
  const messages = [{ role: "system", content: system }, { role: "user", content }];
  return TEXT_MODELS[model]?.chat
    ? { messages, max_completion_tokens: maxTokens, temperature: 0,
      // Thinking would spend extra neurons.
      chat_template_kwargs: { enable_thinking: false }, response_format: { type: "json_object" } }
    : { messages, max_tokens: maxTokens, temperature: 0 };
}

export function parseReply(data) {
  if (data?.success !== true) return null;
  const result = data.result;
  if (typeof result?.text === "string") return { text: result.text, usage: null };
  const reply = result?.choices?.[0]?.message?.content ?? result?.response;
  const text = typeof reply === "string" ? reply : reply && typeof reply === "object" ? JSON.stringify(reply) : "";
  const { prompt_tokens: input, completion_tokens: output } = result?.usage ?? {};
  const usage = Number.isFinite(input) && Number.isFinite(output) && input > 0 ? { input, output } : null;
  return { text, usage };
}

async function boundedJson(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) throw new Error("Response too large");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createWorkersAI({ account, token, fetchRequest = fetch }) {
  return {
    async run({ model, signal, ...request }) {
      const response = await fetchRequest(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
        method: "POST", redirect: "error", signal,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(buildRequest(model, request)),
      });
      if (!response.ok) {
        const dailyLimit = await outOfDailyUse(response);
        // Reading it has already let go of the body when it was read.
        if (!response.bodyUsed) await response.body?.cancel();
        throw new ProviderRejected({ dailyLimit });
      }
      if (!response.body) throw new Error("Processing unavailable");
      const reply = parseReply(await boundedJson(response));
      if (!reply) throw new Error("Processing unavailable");
      // The length of the sound was measured here, so the cost does not depend on the reply.
      return model === SPEECH_MODEL ? { text: reply.text, usage: { seconds: request.seconds } } : reply;
    },
  };
}
