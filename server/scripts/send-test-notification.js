import "dotenv/config";
import { sendEmail, sendWebhook } from "../lib/notifications.js";

// Sends one sample job-failure notification through the same delivery code (and
// retries) the server uses. For checking a real webhook (Gate T3) and real email
// end to end before notifications are wired to real jobs.
//
// Usage: set one or both of these in server/.env, then run `npm run notify:test`:
//   TEST_WEBHOOK_URL  a throwaway Slack/Discord/Teams webhook URL (never a real
//                     team channel, docs/JIRA.md §2.1)
//   TEST_EMAIL_TO     an address to email; needs SMTP_URL set too
//
// Values come from .env, not the command line, so secrets never land in shell
// history.

const webhookUrl = process.env.TEST_WEBHOOK_URL?.trim();
const emailTo = process.env.TEST_EMAIL_TO?.trim();
if (!webhookUrl && !emailTo) {
  console.error("Set TEST_WEBHOOK_URL and/or TEST_EMAIL_TO in server/.env first (see docs/notifications.md).");
  process.exit(1);
}

const event = {
  type: "job.failed",
  occurredAt: new Date().toISOString(),
  job: {
    id: "TESTJOB-JOB00001",
    jobId: "JOB00001",
    name: "TESTJOB",
    owner: "SPOOLIFY",
    status: "OUTPUT",
    returnCode: "CC 0008",
  },
};

async function trySend(label, send) {
  const started = Date.now();
  const result = await send();
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.status === "delivered") {
    console.log(`${label}: delivered on attempt ${result.attempts} after ${seconds} s.`);
    return true;
  }
  console.error(`${label}: not delivered after ${result.attempts} attempt(s) (${seconds} s): ${result.lastError}`);
  return false;
}

const results = await Promise.all([
  webhookUrl && trySend("Webhook", () => sendWebhook(webhookUrl, event, { targetId: "TEST_WEBHOOK_URL" })),
  emailTo && trySend("Email", () => sendEmail(emailTo, event, { targetId: "TEST_EMAIL_TO" })),
]);

if (results.includes(false)) process.exit(1);
