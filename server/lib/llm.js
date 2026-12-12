import Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

// AI assist's connection to the hosted LLM (RA-03, FR-23/24; docs/ai-assist.md).
// config/llm.yaml pins the provider and model, and this is the only code that
// reads it. The API key comes only from LLM_API_KEY, and is never logged or
// returned (NFR-06).
//
// Two providers: "anthropic" (the hosted API) and "mock", a built-in stand-in
// that needs no key, so the mock server's AI assist works with no .env.

const CONFIG_PATH = new URL("../../config/llm.yaml", import.meta.url);
const PROVIDERS = new Set(["anthropic", "mock"]);
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

// What every failed call turns into, so the UI shows "no AI suggestion
// available" instead of an error or a blank answer (NFR-04). reason is for
// logs and tests, never shown as if it were the model's answer.
export class LlmUnavailableError extends Error {
  constructor(reason) {
    super("No AI suggestion available.");
    this.reason = reason;
  }
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`config/llm.yaml: ${name} must be a positive whole number`);
  }
  return value;
}

// Reads config/llm.yaml, with LLM_PROVIDER/LLM_MODEL overriding it. A bad
// file stops startup with a clear message rather than failing on the first call.
export function loadLlmConfig({ env = process.env, path = CONFIG_PATH } = {}) {
  const file = parse(readFileSync(path, "utf8")) ?? {};
  const provider = env.LLM_PROVIDER || file.provider;
  const model = env.LLM_MODEL || file.model;

  if (!PROVIDERS.has(provider)) {
    throw new Error(`config/llm.yaml: provider must be one of ${[...PROVIDERS].join(", ")}`);
  }
  if (typeof model !== "string" || !model.trim()) {
    throw new Error("config/llm.yaml: model must be a model ID");
  }
  if (!EFFORTS.has(file.effort)) {
    throw new Error(`config/llm.yaml: effort must be one of ${[...EFFORTS].join(", ")}`);
  }
  if (file.fallbacks !== undefined && file.fallbacks !== "default") {
    throw new Error('config/llm.yaml: fallbacks must be "default" or left out');
  }

  return {
    provider,
    model: model.trim(),
    effort: file.effort,
    maxTokens: positiveInteger(file.max_tokens, "max_tokens"),
    timeoutMs: positiveInteger(file.timeout_ms, "timeout_ms"),
    fallbacks: file.fallbacks ?? null,
  };
}

// useMock: the mock server passes true, so it uses the built-in stand-in
// unless a real LLM_API_KEY is set.
export function createLlm({ env = process.env, configPath = CONFIG_PATH, useMock = false } = {}) {
  const config = loadLlmConfig({ env, path: configPath });
  const apiKey = env.LLM_API_KEY || null;
  const provider = useMock && !apiKey ? "mock" : config.provider;
  const enabled = provider === "mock" || Boolean(apiKey);
  // Reported with each AI answer (PRD §9.6) and by GET /api/ai/status.
  const modelName = provider === "mock" ? "mock" : `${provider}/${config.model}`;
  const client = provider === "anthropic" && apiKey ? new Anthropic({ apiKey }) : null;

  async function callAnthropic({ system, prompt, schema }) {
    let response;
    try {
      response = await client.beta.messages.create(
        {
          model: config.model,
          max_tokens: config.maxTokens,
          system,
          messages: [{ role: "user", content: prompt }],
          output_config: { effort: config.effort, ...(schema && { format: { type: "json_schema", schema } }) },
          ...(config.fallbacks && { betas: ["server-side-fallback-2026-07-01"], fallbacks: config.fallbacks }),
        },
        { timeout: config.timeoutMs, maxRetries: 1 }
      );
    } catch (err) {
      // Only the error type and status: messages can echo request details.
      const reason = err instanceof Anthropic.APIConnectionTimeoutError ? "timeout" : "api_error";
      console.error(`AI assist call failed: ${err.constructor.name}${err.status ? ` (HTTP ${err.status})` : ""}`);
      throw new LlmUnavailableError(reason);
    }

    // A declined or cut-off answer is not shown as if it were complete.
    if (response.stop_reason === "refusal") throw new LlmUnavailableError("refused");
    if (response.stop_reason === "max_tokens") throw new LlmUnavailableError("truncated");
    return response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
  }

  return {
    // Safe to send to the browser: no key, and nothing that reveals one.
    status() {
      return { enabled, provider, model: modelName };
    },

    // Sends one prompt with a fixed system prompt. Resolves to
    // { text, model, generatedAt }, or rejects with LlmUnavailableError.
    //
    // With schema (a JSON schema), the model must answer with matching JSON,
    // which is parsed into data: { text, data, model, generatedAt }. The mock
    // provider can't write JSON for an unknown schema, so the caller passes
    // mock(prompt), which returns the data the mock answers with.
    async complete({ system, prompt, schema, mock }) {
      if (!enabled) throw new LlmUnavailableError("not_configured");
      let text;
      if (provider !== "mock") text = await callAnthropic({ system, prompt, schema });
      else if (schema) text = JSON.stringify(mock(prompt));
      else text = mockAnswer(prompt);
      if (!text.trim()) throw new LlmUnavailableError("empty");

      const answer = { text, model: modelName, generatedAt: new Date().toISOString() };
      if (schema) {
        try {
          answer.data = JSON.parse(text);
        } catch {
          throw new LlmUnavailableError("invalid_json");
        }
      }
      return answer;
    },
  };
}

// The mock provider's answer: clearly fake, and built only from the prompt it
// was given, so nothing in it can look like real mainframe advice.
function mockAnswer(prompt) {
  // The first line with words in it, skipping <tag> lines that wrap the data.
  const firstLine = prompt.split("\n").find((line) => line.trim() && !/^\s*<[^>]+>\s*$/.test(line)) ?? "";
  return `Mock AI response (no LLM is configured). It received a ${prompt.length}-character prompt starting: "${firstLine.slice(0, 80)}"`;
}
