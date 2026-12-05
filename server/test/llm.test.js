import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createLlm, loadLlmConfig, LlmUnavailableError } from "../lib/llm.js";

// RA-03: the LLM scaffolding in lib/llm.js and GET /api/ai/status. The
// anthropic provider is exercised through the real SDK against a fake
// Anthropic API on localhost, so no key or network is needed.

const serverDir = fileURLToPath(new URL("../", import.meta.url));
const repoDir = fileURLToPath(new URL("../../", import.meta.url));
const realConfig = loadLlmConfig({ env: {} });
const KEY = "sk-ant-test-key-never-shown";

const configDir = mkdtempSync(join(tmpdir(), "spoolify-llm-"));
function writeConfig(overrides = {}) {
  const fields = { provider: "anthropic", model: "test-model", effort: "low", max_tokens: 1000, timeout_ms: 2000, fallbacks: "default", ...overrides };
  const yaml = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  const path = join(configDir, `llm-${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(path, yaml);
  return path;
}

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// ---- Fake Anthropic API: records each request, answers with `reply`.
const requests = [];
let reply = () => ({ status: 200, body: message("An explanation.") });
let fakeApi;

function message(text, stopReason = "end_turn") {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "test-model",
    content: text === null ? [] : [{ type: "text", text }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  };
}

beforeAll(async () => {
  fakeApi = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body || "{}") });
      const answer = await reply();
      if (answer.hang) return; // never answers, so the client times out
      res.writeHead(answer.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  fakeApi.listen(0, "127.0.0.1");
  await once(fakeApi, "listening");
  // The SDK reads its base URL from here when none is passed.
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${fakeApi.address().port}`;
});

afterAll(async () => {
  delete process.env.ANTHROPIC_BASE_URL;
  fakeApi.closeAllConnections();
  await new Promise((resolve) => fakeApi.close(resolve));
});

afterEach(() => {
  requests.length = 0;
  reply = () => ({ status: 200, body: message("An explanation.") });
  vi.restoreAllMocks();
});

describe("config/llm.yaml", () => {
  it("pins a provider and model, and reads every setting", () => {
    expect(realConfig.provider).toBe("anthropic");
    expect(realConfig.model).toMatch(/\S/);
    expect(["low", "medium", "high", "xhigh", "max"]).toContain(realConfig.effort);
    expect(realConfig.maxTokens).toBeGreaterThan(0);
    expect(realConfig.timeoutMs).toBeGreaterThan(0);
  });

  it("lets LLM_PROVIDER and LLM_MODEL override the file", () => {
    const config = loadLlmConfig({ env: { LLM_PROVIDER: "mock", LLM_MODEL: "other-model" } });
    expect(config).toMatchObject({ provider: "mock", model: "other-model" });
  });

  it.each([
    [{ provider: "openai" }, /provider must be one of anthropic, mock/],
    [{ model: undefined }, /model must be a model ID/],
    [{ effort: "extreme" }, /effort must be one of/],
    [{ max_tokens: 0 }, /max_tokens must be a positive whole number/],
    [{ timeout_ms: "soon" }, /timeout_ms must be a positive whole number/],
    [{ fallbacks: "always" }, /fallbacks must be "default" or left out/],
  ])("rejects a bad setting %o with a clear message", (overrides, message) => {
    expect(() => loadLlmConfig({ env: {}, path: writeConfig(overrides) })).toThrow(message);
  });

  // Acceptance: the model ID is read from config/llm.yaml in exactly one place,
  // and nothing else hard-codes a provider or model string.
  it("is read only by lib/llm.js, and no other code names a model", () => {
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        if (["node_modules", "dist", "test", "e2e"].includes(name)) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(js|jsx|mjs)$/.test(name)) files.push(path);
      }
    };
    walk(join(repoDir, "server"));
    walk(join(repoDir, "web", "src"));

    const readers = files.filter((file) => readFileSync(file, "utf8").includes("llm.yaml"));
    expect(readers.map((file) => relative(repoDir, file).replaceAll("\\", "/"))).toEqual(["server/lib/llm.js"]);

    const modelId = new RegExp(`${realConfig.model}|claude-(opus|sonnet|haiku|fable|mythos)-\\d`);
    const naming = files.filter((file) => modelId.test(readFileSync(file, "utf8")));
    expect(naming.map((file) => relative(repoDir, file))).toEqual([]);
  });
});

describe("anthropic provider (fake API on localhost)", () => {
  const anthropic = (overrides) => createLlm({ env: { LLM_API_KEY: KEY }, configPath: writeConfig(overrides) });

  it("sends the configured model, settings, system prompt and key, and returns the text", async () => {
    const answer = await anthropic().complete({ system: "Only use the given text.", prompt: "Explain S0C7." });

    expect(answer).toMatchObject({ text: "An explanation.", model: "anthropic/test-model" });
    expect(Date.parse(answer.generatedAt)).not.toBeNaN();
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.url).toMatch(/^\/v1\/messages/);
    // SDK 1.x sends the key as a Bearer token; older versions used x-api-key.
    expect(request.headers["x-api-key"] ?? request.headers.authorization).toMatch(new RegExp(`^(Bearer )?${KEY}$`));
    expect(request.headers["anthropic-beta"]).toContain("server-side-fallback-2026-07-01");
    expect(request.body).toMatchObject({
      model: "test-model",
      max_tokens: 1000,
      system: "Only use the given text.",
      messages: [{ role: "user", content: "Explain S0C7." }],
      output_config: { effort: "low" },
      fallbacks: "default",
    });
  });

  it("leaves out fallbacks when the config does", async () => {
    await anthropic({ fallbacks: undefined }).complete({ system: "s", prompt: "p" });
    expect(requests[0].body).not.toHaveProperty("fallbacks");
    expect(requests[0].headers["anthropic-beta"] ?? "").not.toContain("server-side-fallback");
  });

  it("reports itself as enabled, without the key", () => {
    const status = anthropic().status();
    expect(status).toEqual({ enabled: true, provider: "anthropic", model: "anthropic/test-model" });
    expect(JSON.stringify(status)).not.toContain(KEY);
  });

  it.each([
    ["an API error (after one retry)", () => ({ status: 500, body: { type: "error", error: { type: "api_error", message: "boom" } } }), "api_error", 2],
    ["a refusal", () => ({ status: 200, body: message("Partial", "refusal") }), "refused", 1],
    ["an answer cut off at max_tokens", () => ({ status: 200, body: message("Half an expla", "max_tokens") }), "truncated", 1],
    ["an empty answer", () => ({ status: 200, body: message(null) }), "empty", 1],
    ["a blank answer", () => ({ status: 200, body: message("   \n") }), "empty", 1],
  ])("turns %s into 'No AI suggestion available.'", async (_, answer, reason, calls) => {
    reply = answer;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const error = await anthropic().complete({ system: "s", prompt: "p" }).catch((err) => err);

    expect(error).toBeInstanceOf(LlmUnavailableError);
    expect(error.message).toBe("No AI suggestion available.");
    expect(error.reason).toBe(reason);
    expect(requests).toHaveLength(calls);
  });

  it("gives up after timeout_ms instead of waiting on a slow model", async () => {
    reply = () => ({ hang: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const started = Date.now();
    const error = await anthropic({ timeout_ms: 200 }).complete({ system: "s", prompt: "p" }).catch((err) => err);

    expect(error).toBeInstanceOf(LlmUnavailableError);
    expect(error.reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("never logs the key when a call fails (NFR-06)", async () => {
    reply = () => ({ status: 401, body: { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${KEY}` } } });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await anthropic().complete({ system: "s", prompt: "p" }).catch(() => {});

    expect(logged).toHaveBeenCalled();
    expect(JSON.stringify(logged.mock.calls)).not.toContain(KEY);
  });

  it("is off without LLM_API_KEY, and fails a call without contacting the API", async () => {
    const llm = createLlm({ env: {}, configPath: writeConfig() });
    expect(llm.status()).toEqual({ enabled: false, provider: "anthropic", model: "anthropic/test-model" });
    await expect(llm.complete({ system: "s", prompt: "p" })).rejects.toMatchObject({ reason: "not_configured" });
    expect(requests).toHaveLength(0);
  });
});

describe("mock provider", () => {
  it("answers with no key, clearly marked as a mock built only from the prompt", async () => {
    const llm = createLlm({ env: {}, useMock: true });
    expect(llm.status()).toEqual({ enabled: true, provider: "mock", model: "mock" });

    const answer = await llm.complete({ system: "s", prompt: "\nJOB HELLO ended with CC 0008\nmore lines" });
    expect(answer.model).toBe("mock");
    expect(answer.text).toMatch(/^Mock AI response/);
    expect(answer.text).toContain("JOB HELLO ended with CC 0008");
    expect(requests).toHaveLength(0);
  });

  it("is replaced by the real provider once LLM_API_KEY is set", async () => {
    const llm = createLlm({ env: { LLM_API_KEY: KEY }, configPath: writeConfig(), useMock: true });
    expect(llm.status().provider).toBe("anthropic");
    await llm.complete({ system: "s", prompt: "p" });
    expect(requests).toHaveLength(1);
  });
});

// Acceptance: AI assist works end to end against the mock server, with no
// .env and no organization or environment set up.
describe("GET /api/ai/status on the mock server", () => {
  let mock;
  afterAll(() => mock?.kill());

  it("reports the mock LLM as enabled, with no key anywhere in the response", async () => {
    const port = await freePort();
    mock = spawn(process.execPath, ["mock-server.js"], {
      cwd: serverDir,
      env: { ...process.env, MOCK_PORT: String(port), SPOOLIFY_DB: ":memory:", LLM_API_KEY: "", LLM_PROVIDER: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    mock.stdout.on("data", (chunk) => (output += chunk));
    mock.stderr.on("data", (chunk) => (output += chunk));
    await new Promise((resolve, reject) => {
      mock.stdout.on("data", () => output.includes("Mock server running") && resolve());
      mock.once("exit", (code) => reject(new Error(`Mock server exited with ${code}. ${output}`)));
      setTimeout(() => reject(new Error(`Mock server did not start. ${output}`)), 10000);
    });

    const res = await fetch(`http://127.0.0.1:${port}/api/ai/status`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, provider: "mock", model: "mock" });
  });
});
