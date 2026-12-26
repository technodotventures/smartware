// The Model port (spec §4.6): the chat model a server uses for model-backed reflect, such as extraction. Any
// OpenAI-compatible chat completions endpoint (OpenAI, OpenRouter, DeepSeek, a local server). No SDK dependency.

import { stripTrailingSlashes } from "./text.js";

export interface ModelUsage {
  model: string;
  input_tokens: number;
  /** Of input_tokens, those served from the provider's prompt cache (billed at the cache rate), when reported. */
  cached_input_tokens: number;
  output_tokens: number;
  /** Provider-reported cost in USD when the provider reports it (OpenRouter does), otherwise null. */
  cost_usd: number | null;
}

export interface ChatMessage { role: "system" | "user" | "assistant"; content: string }

export interface ChatModel {
  /** Declared in capabilities and on every job that used it. */
  readonly name: string;
  complete(messages: ChatMessage[], opts?: { json?: boolean; maxTokens?: number }): Promise<{ text: string; usage: ModelUsage }>;
}

export interface OpenAiCompatibleOptions {
  /** Base URL up to /v1, for example https://openrouter.ai/api/v1. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  /** Maximum attempts for temporary server failures (default 5). */
  attempts?: number;
  fetchImpl?: typeof fetch;
  /** Extra request fields the provider needs, for example {"thinking": {"type": "disabled"}} for DeepSeek. */
  extraBody?: Record<string, unknown>;
}

/** A ChatModel over an OpenAI-compatible /chat/completions endpoint. */
export function openAiCompatible(o: OpenAiCompatibleOptions): ChatModel {
  const base = stripTrailingSlashes(o.baseUrl);
  const doFetch = o.fetchImpl ?? fetch;
  const endpoint = new URL(base);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("expected a model endpoint without credentials, query or fragment");
  }
  const limitField = endpoint.hostname === "api.deepseek.com" ? "max_tokens" : "max_completion_tokens";
  const attempts = o.attempts ?? 5;
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new Error("attempts must be a positive integer");
  return {
    name: `openai-compatible:${o.model}@${base}`,
    async complete(messages, opts = {}) {
      const body: Record<string, unknown> = { ...o.extraBody, model: o.model, messages, [limitField]: opts.maxTokens ?? 1200 };
      if (opts.json) body.response_format = { type: "json_object" };
      for (let a = 0; ; a++) {
        let r: Response;
        try {
          r = await doFetch(`${base}/chat/completions`, {
            method: "POST", redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? 120_000),
            headers: { "content-type": "application/json", ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}) },
            body: JSON.stringify(body),
          });
        } catch (e) {
          // A dropped response may already have been billed.
          throw new Error("model API unreachable", { cause: e });
        }
        if (r.ok) {
          const b = (await r.json()) as Record<string, any>;
          const text = b.choices?.[0]?.message?.content;
          if (typeof text !== "string" || !text.trim()) throw new Error("model API returned no text");
          const u = b.usage ?? {};
          return {
            text,
            usage: { model: String(b.model ?? o.model), input_tokens: Number(u.prompt_tokens ?? 0),
              cached_input_tokens: Number(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0),
              output_tokens: Number(u.completion_tokens ?? 0),
              cost_usd: typeof u.cost === "number" ? u.cost : null },
          };
        }
        await r.body?.cancel();
        if (r.status < 500) {
          throw new Error(`the model API refused the request (${r.status}): check the model name, key and credit`);
        }
        if (a + 1 >= attempts) throw new Error(`model API error ${r.status}`);
        await backoff(a);
      }
    },
  };
}

const backoff = (a: number) => new Promise((ok) => setTimeout(ok, 2 ** a * 500 * (0.5 + Math.random())));

/** Parse "openai:<model>@<base-url>" (the same form as smartware eval --reader). */
export function chatModelFrom(spec: string, apiKey: string | undefined, extraBody?: Record<string, unknown>): ChatModel {
  if (!spec.startsWith("openai:")) throw new Error(`unknown model ${spec}: use openai:<model>@<base-url>`);
  const rest = spec.slice(7);
  const at = rest.indexOf("@");
  const model = at < 0 ? rest : rest.slice(0, at);
  const baseUrl = at < 0 ? "https://api.openai.com/v1" : rest.slice(at + 1);
  if (!model) throw new Error(`no model name in ${spec}`);
  return openAiCompatible({ baseUrl, model, apiKey, ...(extraBody ? { extraBody } : {}) });
}
