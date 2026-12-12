# Notifications

How Spoolify tells people about job, chain and schedule events without an open browser tab (PRD §6 FR-21, §7 NFR-05).

Built so far:

- **Webhook delivery** (MF-04, SPOOL-43) and **email delivery** (MF-05, SPOOL-44), both with the same retry/backoff, in `server/lib/notifications.js`.
- **Notification targets** (MF-03, SPOOL-42): `POST`/`GET /api/notifications`, saved per organization or per user, each with its latest delivery result. See [Targets](#targets) and [api.md](api.md) §§31–32.

Still to come: **event wiring** (MF-06, SPOOL-45), firing events from the scheduler and chain engine into delivery.

Until MF-06 lands nothing in the running server sends notifications. `npm run notify:test` (below) is the way to try delivery today.

## Targets

A target is where notifications go: one email address or webhook URL, subscribed to one or more event types. They are stored in the `notification_targets` table (migration 9) by `server/lib/notification-targets.js`, and the routes are in `server/routes/notification-routes.js`.

- **`scope: "org"`**: the organization's target. Only its admins create and see it.
- **`scope: "user"`**: one user's own target. Any operator or admin can create one for themselves, and only they see it.
- **The address or URL is encrypted** with `SPOOLIFY_SECRET_KEY`, like environment credentials, because webhook URLs carry their secret. The API shows a webhook only as `https://host/…`.
- **Failures are visible.** Each target keeps its latest delivery result (`lastDelivery` in the API). `recordDelivery(targetId, result)` saves what `sendWebhook`/`sendEmail` resolved to, so a failed delivery shows up for whoever can see the target: the organization's admins for an org target.

For MF-06, `targetsForEvent(orgId, eventType)` returns every target in the organization subscribed to that event, with the real, decrypted address or URL, ready to pass to `sendWebhook`/`sendEmail`. It is for the server only; never send its result to a client.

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

## Email delivery

One plain-text email per event, sent over SMTP with [nodemailer](https://nodemailer.com/).

```
Subject: Spoolify: Job failed: PAYROLL (JOB00042, owner SHARIB, CC 0008)

Job failed: PAYROLL (JOB00042, owner SHARIB, CC 0008)

Job:          PAYROLL (JOB00042)
Owner:        SHARIB
Status:       OUTPUT
Return code:  CC 0008
When:         2026-12-03T15:00:00.000Z

Sent by Spoolify.
```

Details that an event does not have are left out.

### Settings (`server/.env`)

| Variable | Meaning |
|---|---|
| `SMTP_URL` | The mail server, with its login: `smtps://user:password@host:465` (TLS from the start) or `smtp://user:password@host:587` (upgrades with STARTTLS when the server offers it). Write `@` in the user name as `%40`. Unset turns email off. |
| `SMTP_FROM` | Optional sender, e.g. `Spoolify <alerts@example.com>`. Defaults to the `SMTP_URL` user name when it is an email address (most providers, Gmail included, require that), else `spoolify@localhost`. |

For Gmail, use an [app password](https://support.google.com/accounts/answer/185833), not your normal password: `smtps://you%40gmail.com:<app password>@smtp.gmail.com:465`.

### When email is not set up

`sendEmail` fails at once, with no retries, when `SMTP_URL` is unset or blank (`email is not set up: set SMTP_URL in server/.env`) or not an `smtp://`/`smtps://` URL. It resolves to `{ status: "failed", attempts: 0, lastError }` and logs `Notification <type> to <target>: not sent (<reason>)`, so an email target never fails silently. `recordDelivery` saves it on the target, where an admin can see it (see [Targets](#targets)).

## Retry and backoff (NFR-05)

| Attempt | When |
|---|---|
| 1 | Straight away, when the event happens |
| 2 | 5 s after attempt 1 failed |
| 3 | 30 s after attempt 2 failed |
| 4 | 2 min after attempt 3 failed |

Webhooks and email follow the same rules.

- A webhook attempt fails on a network error, no reply within **10 s**, or any non-`2xx` status, `4xx` included (someone may fix a broken webhook between tries).
- An email attempt fails on a network error, no reply from the mail server within **10 s**, a refused login, or any rejection (temporary `4xx` or permanent `5xx`).
- After attempt 4 fails, the delivery is **failed**. `sendWebhook` and `sendEmail` resolve to `{ status: "failed", attempts: 4, lastError }` and the server log says `Notification <type> to <target>: failed after 4 attempts (<reason>)`. `recordDelivery` saves that result on the target, so an admin can see it (see [Targets](#targets)).
- Each failed attempt before the last logs one `attempt N failed (<reason>), retrying` line.
- The worst case, from event to "failed", is about 3 min (4 × 10 s timeouts plus 2 min 35 s of waits).

## Never blocking the caller

`sendWebhook(url, event, { targetId })` and `sendEmail(to, event, { targetId })` never throw and never makes its caller wait on the endpoint. It returns a promise for the final result, which callers may ignore. All waiting happens on timers, so a slow or broken webhook or mail server only holds up its own retries, never job submission or `GET /api/stream` (the PRD §8 isolation rule MF-06 builds on).

## Secrets (NFR-06)

Slack, Discord and Teams webhook URLs carry their secret in the path, and `SMTP_URL` carries the mail password, so both are treated like passwords:

- They are never logged. Log lines name the target by its id (`targetId`), and an error that contains the webhook URL, `SMTP_URL` or the mail password has it replaced with `<secret>`.
- `npm run notify:test` reads them from `server/.env`, never the command line, so they stay out of shell history.

## Trying it for real

1. For a webhook, make a **throwaway** incoming webhook, never a real team channel ([JIRA.md](JIRA.md) §2.1). In Discord: a test server → channel settings → Integrations → Webhooks → New Webhook → Copy Webhook URL. In Slack: an incoming-webhook app in a test workspace.
2. Add what you want to test to `server/.env`:
   ```
   TEST_WEBHOOK_URL=https://discord.com/api/webhooks/...
   SMTP_URL=smtps://you%40gmail.com:app-password@smtp.gmail.com:465
   TEST_EMAIL_TO=you@example.com
   ```
3. Run:
   ```bash
   cd server && npm run notify:test
   ```
   It sends one sample `job.failed` event to each one that is set, through the same code and retries as the server, then prints `Webhook: delivered on attempt N after X s` (and the same for `Email`) or why it failed.

## Tests

`server/test/notifications.test.js` posts to a real local HTTP server that answers each request with a chosen status or never answers. `server/test/email-notifications.test.js` sends to a real local SMTP server ([smtp-server](https://nodemailer.com/extras/smtp-server/), a dev dependency) that accepts or rejects each email. See [testing.md](testing.md).
