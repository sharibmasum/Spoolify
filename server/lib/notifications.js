import nodemailer from "nodemailer";

// Notification delivery by webhook and email (FR-21, NFR-05). See docs/notifications.md.
//
// Webhook: one plain JSON POST per event, no Slack/Teams app: Slack, Teams and
// Discord incoming-webhook URLs all accept it. Email: one plain-text email per
// event over SMTP (SMTP_URL in server/.env).
//
// Both use the same retry rules. The first attempt goes out straight away
// (NFR-05: within 10 s). A failed attempt (network error, timeout, non-2xx
// reply or SMTP error) is retried after each delay in RETRY_DELAYS_MS, then the
// delivery is marked failed.
//
// sendWebhook and sendEmail never throw and never make their caller wait on the
// endpoint: they return a promise for the final result, which callers may
// ignore. A slow or broken endpoint only ever holds up its own retries.
//
// Webhook URLs carry their secret in the path (Slack, Discord, Teams) and
// SMTP_URL carries the mail password, so neither is ever logged or put in an
// error message (NFR-06).

export const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
export const ATTEMPT_TIMEOUT_MS = 10_000;

const EVENT_LABELS = {
  "job.failed": "Job failed",
  "chain.failed": "Chain failed",
  "chain.completed": "Chain completed",
  "schedule.failed": "Schedule failed",
};

// Every event type a notification target can subscribe to (SPOOL-42).
export const EVENT_TYPES = Object.keys(EVENT_LABELS);

// A one-line summary a person can read in a chat channel or an email subject.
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

// The webhook JSON body. Slack and Teams show `text`, Discord shows `content`;
// both hold the same summary. `event` carries the full details for anything else.
export function buildPayload(event) {
  const text = formatMessage(event);
  return { text, content: text, event };
}

// The email: the summary as the subject, and one detail per line in the body.
export function buildEmail(event) {
  const lines = [];
  const add = (label, value) => {
    if (value !== null && value !== undefined && value !== "") lines.push(`${`${label}:`.padEnd(13)} ${value}`);
  };
  if (event.job) {
    add("Job", `${event.job.name} (${event.job.jobId})`);
    add("Owner", event.job.owner);
    add("Status", event.job.status);
    add("Return code", event.job.returnCode);
  }
  add("Chain", event.chain?.name);
  add("Schedule", event.schedule?.name);
  add("When", event.occurredAt);

  const heading = formatMessage(event).replace(/^Spoolify: /, "");
  const text = [heading, "", ...lines, "", "Sent by Spoolify."].join("\n");
  return { subject: formatMessage(event), text };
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
  return postWithRetries(url, buildPayload(event), {
    label: `Notification ${event.type} to ${targetId}`,
    retryDelaysMs,
    attemptTimeoutMs,
  });
}

// Sends any JSON to one URL with the same retries. Also used for job callbacks
// (job-callbacks.js). label names the delivery in log lines, never the URL.
export async function postWithRetries(
  url,
  payload,
  { label, retryDelaysMs = RETRY_DELAYS_MS, attemptTimeoutMs = ATTEMPT_TIMEOUT_MS },
) {
  const body = JSON.stringify(payload);
  return withRetries(() => postOnce(url, body, attemptTimeoutMs), { label, retryDelaysMs, secrets: [url] });
}

// A URL this server may send to: https, at most 2048 characters, with no user name or
// password in it. Returns it normalized, or null.
export function parseHttpsUrl(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 2048) return null;
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

// Sends one event to one email address over SMTP_URL, with the same retries.
// With no SMTP_URL set it fails at once with a clear error instead of retrying
// or dropping the email silently. smtpUrl exists so tests can point at a fake
// mail server.
export async function sendEmail(
  to,
  event,
  {
    targetId = "email",
    retryDelaysMs = RETRY_DELAYS_MS,
    attemptTimeoutMs = ATTEMPT_TIMEOUT_MS,
    smtpUrl = process.env.SMTP_URL,
    from = process.env.SMTP_FROM,
  } = {},
) {
  smtpUrl = smtpUrl?.trim();
  if (!smtpUrl) {
    const lastError = "email is not set up: set SMTP_URL in server/.env";
    console.error(`Notification ${event.type} to ${targetId}: not sent (${lastError})`);
    return { status: "failed", attempts: 0, lastError };
  }

  if (!isSmtpUrl(smtpUrl)) {
    const lastError = "SMTP_URL in server/.env is not an smtp:// or smtps:// URL";
    console.error(`Notification ${event.type} to ${targetId}: not sent (${lastError})`);
    return { status: "failed", attempts: 0, lastError };
  }

  const secrets = [smtpUrl, smtpPassword(smtpUrl)];
  const transport = nodemailer.createTransport({
    url: smtpUrl,
    connectionTimeout: attemptTimeoutMs,
    greetingTimeout: attemptTimeoutMs,
    socketTimeout: attemptTimeoutMs,
  });

  const message = { from: from?.trim() || defaultFrom(smtpUrl), to, ...buildEmail(event) };
  try {
    return await withRetries(() => transport.sendMail(message), {
      label: `Notification ${event.type} to ${targetId}`,
      retryDelaysMs,
      secrets,
    });
  } finally {
    transport.close();
  }
}

async function withRetries(attemptOnce, { label, retryDelaysMs, secrets }) {
  const maxAttempts = retryDelaysMs.length + 1;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1) await sleep(retryDelaysMs[attempt - 2]);
    try {
      await attemptOnce();
      return { status: "delivered", attempts: attempt, lastError: null };
    } catch (err) {
      lastError = scrub(err.message, secrets);
      if (attempt < maxAttempts) {
        console.error(`${label}: attempt ${attempt} failed (${lastError}), retrying`);
      }
    }
  }

  console.error(`${label}: failed after ${maxAttempts} attempts (${lastError})`);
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

function isSmtpUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "smtp:" || url.protocol === "smtps:") && url.hostname !== "";
  } catch {
    return false;
  }
}

function smtpPassword(smtpUrl) {
  try {
    return decodeURIComponent(new URL(smtpUrl).password);
  } catch {
    return "";
  }
}

// The SMTP login when it is an email address (most providers require that),
// else a placeholder. SMTP_FROM overrides it.
function defaultFrom(smtpUrl) {
  try {
    const user = decodeURIComponent(new URL(smtpUrl).username);
    if (user.includes("@")) return `Spoolify <${user}>`;
  } catch {
    // Fall through to the placeholder.
  }
  return "Spoolify <spoolify@localhost>";
}

function scrub(message, secrets) {
  let text = String(message);
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join("<secret>");
  }
  return text;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
