// Webhook delivery for notifications (FR-21, NFR-05). See docs/notifications.md.
//
// One plain JSON POST per event, no Slack/Teams app: Slack, Teams and Discord
// incoming-webhook URLs all accept it. The first attempt goes out straight away
// (NFR-05: within 10 s). A failed attempt (network error, timeout or any non-2xx
// reply) is retried after each delay in RETRY_DELAYS_MS, then the delivery is
// marked failed.
//
// sendWebhook never throws and never makes its caller wait on the endpoint:
// it returns a promise for the final result, which callers may ignore. A slow
// or broken webhook only ever holds up its own retries.
//
// Webhook URLs carry their secret in the path (Slack, Discord, Teams), so they
// are never logged or put in an error message (NFR-06).

export const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
export const ATTEMPT_TIMEOUT_MS = 10_000;

const EVENT_LABELS = {
  "job.failed": "Job failed",
  "chain.failed": "Chain failed",
  "chain.completed": "Chain completed",
  "schedule.failed": "Schedule failed",
};

// A one-line summary a person can read in a chat channel.
export function formatMessage(event) {
  const label = EVENT_LABELS[event.type] ?? event.type;
  const job = event.job;
  if (job) {
    const result = job.returnCode ? `, ${job.returnCode}` : "";
    return `Spoolify: ${label}: ${job.name} (${job.jobId}, owner ${job.owner}${result})`;
  }
  const name = event.chain?.name ?? event.schedule?.name;
  return name ? `Spoolify: ${label}: ${name}` : `Spoolify: ${label}`;
}

// The JSON body. Slack and Teams show `text`, Discord shows `content`; both
// hold the same summary. `event` carries the full details for anything else.
export function buildPayload(event) {
  const text = formatMessage(event);
  return { text, content: text, event };
}

// Sends one event to one webhook URL, retrying with backoff.
// targetId is only used to name the target in log lines (never the URL).
// retryDelaysMs and attemptTimeoutMs exist so tests can use short waits.
// Resolves to { status: "delivered" | "failed", attempts, lastError }.
export async function sendWebhook(
  url,
  event,
  { targetId = "webhook", retryDelaysMs = RETRY_DELAYS_MS, attemptTimeoutMs = ATTEMPT_TIMEOUT_MS } = {},
) {
  const body = JSON.stringify(buildPayload(event));
  const maxAttempts = retryDelaysMs.length + 1;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1) await sleep(retryDelaysMs[attempt - 2]);
    try {
      await postOnce(url, body, attemptTimeoutMs);
      return { status: "delivered", attempts: attempt, lastError: null };
    } catch (err) {
      lastError = scrub(err.message, url);
      if (attempt < maxAttempts) {
        console.error(`Notification ${event.type} to ${targetId}: attempt ${attempt} failed (${lastError}), retrying`);
      }
    }
  }

  console.error(`Notification ${event.type} to ${targetId}: failed after ${maxAttempts} attempts (${lastError})`);
  return { status: "failed", attempts: maxAttempts, lastError };
}

async function postOnce(url, body, timeoutMs) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err.name === "TimeoutError") throw new Error(`no reply within ${timeoutMs} ms`);
    throw new Error(err.cause?.code ?? err.message);
  }
  // Drain the body so the connection is released.
  await res.text().catch(() => {});
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

function scrub(message, url) {
  return String(message).split(url).join("<webhook URL>");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
