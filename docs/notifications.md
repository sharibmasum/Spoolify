# Notifications

How Spoolify tells people about job, chain and schedule events without an open browser tab (PRD §6 FR-21, §7 NFR-05).

Built so far: **webhook delivery with retry/backoff** (MF-04, SPOOL-43), in `server/lib/notifications.js`.
Still to come, each in its own ticket:

| Piece | Ticket | Adds |
|---|---|---|
| Notification targets | MF-03 (SPOOL-42) | `POST`/`GET /api/notifications`, saved targets scoped to an org, and a record of failed deliveries an admin can see |
| Email delivery | MF-05 (SPOOL-44) | The same events by email |
| Event wiring | MF-06 (SPOOL-45) | Firing events from the scheduler and chain engine into delivery |

Until MF-06 lands nothing in the running server sends notifications. `npm run notify:test` (below) is the way to try delivery today.

## Event types

| `type` | Sent when | Details in the event |
|---|---|---|
| `job.failed` | A job ends with a failing return code | `job`: the shared job shape from [api.md](api.md) |
| `chain.failed` | A chain stops on a failed step | `chain` |
| `chain.completed` | Every step of a chain succeeded | `chain` |
| `schedule.failed` | A schedule could not submit its job | `schedule` |

Every event also has `occurredAt` (ISO 8601). MF-06 decides exactly when each event fires.

## Webhook delivery

One `POST` with a JSON body per event, to the target's URL. There is no Slack or Teams app: their incoming-webhook URLs, and Discord's, take a plain POST.

```json
{
  "text": "Spoolify: Job failed: PAYROLL (JOB00042, owner SHARIB, CC 0008)",
  "content": "Spoolify: Job failed: PAYROLL (JOB00042, owner SHARIB, CC 0008)",
  "event": { "type": "job.failed", "occurredAt": "2026-12-03T15:00:00.000Z", "job": { "...": "..." } }
}
```

- `text` is what Slack and Teams show. `content` is what Discord shows. Both hold the same one-line summary.
- `event` is the full event, for any other receiver that wants the details.
- Any `2xx` reply counts as delivered.

## Retry and backoff (NFR-05)

| Attempt | When |
|---|---|
| 1 | Straight away, when the event happens |
| 2 | 5 s after attempt 1 failed |
| 3 | 30 s after attempt 2 failed |
| 4 | 2 min after attempt 3 failed |

- An attempt fails on a network error, no reply within **10 s**, or any non-`2xx` status, `4xx` included (someone may fix a broken webhook between tries).
- After attempt 4 fails, the delivery is **failed**. `sendWebhook` resolves to `{ status: "failed", attempts: 4, lastError }` and the server log says `Notification <type> to <target>: failed after 4 attempts (<reason>)`. Saving that result so an admin can see it in the app comes with MF-03, which owns the targets table.
- Each failed attempt before the last logs one `attempt N failed (<reason>), retrying` line.
- The worst case, from event to "failed", is about 3 min (4 × 10 s timeouts plus 2 min 35 s of waits).

## Never blocking the caller

`sendWebhook(url, event, { targetId })` never throws and never makes its caller wait on the endpoint. It returns a promise for the final result, which callers may ignore. All waiting happens on timers, so a slow or broken webhook only holds up its own retries, never job submission or `GET /api/stream` (the PRD §8 isolation rule MF-06 builds on).

## Secrets (NFR-06)

Slack, Discord and Teams webhook URLs carry their secret in the path, so the URL is treated like a password:

- It is never logged. Log lines name the target by its id (`targetId`), and an error that contains the URL has it replaced with `<webhook URL>`.
- `npm run notify:test` reads it from `server/.env`, never the command line, so it stays out of shell history.

## Trying it with a real webhook

1. Make a **throwaway** incoming webhook, never a real team channel ([JIRA.md](JIRA.md) §2.1). In Discord: a test server → channel settings → Integrations → Webhooks → New Webhook → Copy Webhook URL. In Slack: an incoming-webhook app in a test workspace.
2. Add it to `server/.env`:
   ```
   TEST_WEBHOOK_URL=https://discord.com/api/webhooks/...
   ```
3. Run:
   ```bash
   cd server && npm run notify:test
   ```
   It sends one sample `job.failed` event through the same code and retries as the server, then prints `Delivered on attempt N after X s` or why it failed.

## Tests

`server/test/notifications.test.js` posts to a real local HTTP server that answers each request with a chosen status or never answers. See [testing.md](testing.md).
