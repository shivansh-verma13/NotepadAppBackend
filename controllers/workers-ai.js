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

// The processor refused the request, so it did no work and there is nothing to pay.
export class ProviderRejected extends Error {
  constructor() { super("Processing rejected"); }
}

export function neuronsFor(model, usage) {
  const rate = TEXT_MODELS[model] ?? VISION_MODELS[model];
  if (!rate || !usage) return null;
  return (usage.input * rate.input + usage.output * rate.output) / 1_000_000;
}

export function buildRequest(model, { system, text, image, maxTokens }) {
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
        await response.body?.cancel();
        throw new ProviderRejected();
      }
      if (!response.body) throw new Error("Processing unavailable");
      const reply = parseReply(await boundedJson(response));
      if (!reply) throw new Error("Processing unavailable");
      return reply;
    },
  };
}
