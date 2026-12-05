# AI assist

AI assist (PRD FR-23/24) sends a job's own text to a hosted LLM and shows what
comes back. This doc covers the scaffolding every AI feature shares (RA-03).
"Explain this job" (RA-04) and "Suggest a fix" (RA-05) build on it and add
their own sections here.

**The rule that never changes (PRD §3, §15):** AI assist explains and drafts. It
never submits, cancels or changes anything on its own. A person always clicks
submit.

## Configuration

The provider and model are pinned in [`config/llm.yaml`](../config/llm.yaml),
and `server/lib/llm.js` is the only code that reads it. No other file names a
model or provider; `server/test/llm.test.js` fails if one does.

| Setting | In `config/llm.yaml` | What it does |
|---|---|---|
| `provider` | `anthropic` | Which hosted API to call. `mock` is also accepted (below). |
| `model` | `claude-opus-5-5` | The pinned model ID. |
| `effort` | `low` | How much the model reasons before answering. Lower is faster, which matters for NFR-04's 5-second target. |
| `max_tokens` | `16000` | The longest answer allowed. An answer cut off at this limit counts as a failure, not a partial answer. |
| `timeout_ms` | `30000` | How long to wait before giving up. |
| `fallbacks` | `default` | If the model declines a request, the API retries it on another model in the same call. Delete the line to turn this off. |

Environment variables (in `server/.env`, never committed):

- `LLM_API_KEY`: the provider's API key. **AI assist is off until this is set.**
- `LLM_PROVIDER`, `LLM_MODEL`: optional. They override `provider` and `model`
  for one machine, e.g. to try another model, without editing the pinned file.

The real server reads `server/.env` at startup. A bad `config/llm.yaml` stops
startup with a message naming the bad setting.

## The mock provider

The mock server needs no `.env`, so it uses a built-in stand-in LLM, `mock`,
unless `LLM_API_KEY` is set. Its answers start with "Mock AI response" and only
repeat the start of the prompt it was given, so a mock answer can't be mistaken
for real advice. To try the real model while working against the mock server,
set `LLM_API_KEY` in the environment you run `npm run mock` from.

## How a call works (`server/lib/llm.js`)

`createLlm()` returns an object with two methods:

- `status()` returns `{ enabled, provider, model }`. `model` is
  `provider/model-id` (e.g. `anthropic/claude-opus-5-5`), or `mock`.
- `complete({ system, prompt })` sends one request: a fixed system prompt plus
  the user prompt. It resolves to `{ text, model, generatedAt }`, which matches
  the AI explanation shape in PRD §9.6. On failure it rejects with
  `LlmUnavailableError`, whose message is always "No AI suggestion available."

Every failure ends the same way, so the UI shows "no AI suggestion available"
and never a blank or half-finished answer (NFR-04):

| What happened | `reason` |
|---|---|
| No `LLM_API_KEY` | `not_configured` |
| Took longer than `timeout_ms` | `timeout` |
| The API returned an error (retried once first) | `api_error` |
| The model declined (after any fallback) | `refused` |
| The answer hit `max_tokens` | `truncated` |
| The answer was empty or only whitespace | `empty` |

## Keeping the key secret (NFR-06)

- The key is read only from `LLM_API_KEY` and passed straight to the SDK.
- `status()` and `GET /api/ai/status` never include it.
- When a call fails, the log line has only the error type and HTTP status,
  never the error message, since a provider's message can echo request details.
- `config/llm.yaml` holds no secrets, so it is committed. `server/.env` is
  gitignored.

The tests check all of this with a key planted in a failing response.

## Endpoints

- `GET /api/ai/status`: whether AI assist is on, and which model answers
  ([docs/api.md](api.md), section 28). The dashboard uses it to decide whether
  to show AI actions.

## Not built yet

- The "off by default per organization" switch. It is a follow-up to RA-04,
  now that organizations exist (CC-04).
- Prompts and grounding rules, which come with RA-04 and RA-05.
