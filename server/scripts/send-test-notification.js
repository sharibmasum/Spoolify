import "dotenv/config";
import { sendWebhook } from "../lib/notifications.js";

// Sends one sample job-failure notification to a real webhook, through the same
// delivery code (and retries) the server uses. For checking a Slack/Discord/
// Teams webhook end to end (Gate T3) before notifications are wired to real jobs.
//
// Usage: put a throwaway webhook URL in server/.env as TEST_WEBHOOK_URL
// (never a real team channel, docs/JIRA.md §2.1), then:
//   npm run notify:test
//
// The URL is read from .env, not the command line, so its secret never lands in
// shell history.

const url = process.env.TEST_WEBHOOK_URL?.trim();
if (!url) {
  console.error("Set TEST_WEBHOOK_URL in server/.env to a throwaway webhook URL first.");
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

const started = Date.now();
const result = await sendWebhook(url, event, { targetId: "TEST_WEBHOOK_URL" });
const seconds = ((Date.now() - started) / 1000).toFixed(1);

if (result.status === "delivered") {
  console.log(`Delivered on attempt ${result.attempts} after ${seconds} s. Check the channel for the message.`);
} else {
  console.error(`Not delivered after ${result.attempts} attempts (${seconds} s): ${result.lastError}`);
  process.exit(1);
}
