# Notifications

How Spoolify tells people about job, chain and schedule events without an open browser tab (PRD §6 FR-21, §7 NFR-05).

All of it is built:

- **Webhook delivery** (MF-04, SPOOL-43) and **email delivery** (MF-05, SPOOL-44), both with the same retry/backoff, in `server/lib/notifications.js`.
- **Notification targets** (MF-03, SPOOL-42): `POST`/`GET /api/notifications`, saved per organization or per user, each with its latest delivery result. See [Targets](#targets) and [api.md](api.md) §§31–32.
- **Event wiring** (MF-06, SPOOL-45): the real server fires the events below at the saved targets. See [When events fire](#when-events-fire). `npm run notify:test` (below) still sends a sample event to try delivery by itself.

The mock server never sends notifications: it keeps targets so the API and the web app work, but no job, chain or schedule there triggers one.

## Targets

A target is where notifications go: one email address or webhook URL, subscribed to one or more event types. They are stored in the `notification_targets` table (migration 9) by `server/lib/notification-targets.js`, and the routes are in `server/routes/notification-routes.js`.

- **`scope: "org"`**: the organization's target. Only its admins create and see it.
- **`scope: "user"`**: one user's own target. Any operator or admin can create one for themselves, and only they see it.
- **The address or URL is encrypted** with `SPOOLIFY_SECRET_KEY`, like environment credentials, because webhook URLs carry their secret. The API shows a webhook only as `https://host/…`.
- **Failures are visible.** Each target keeps its latest delivery result (`lastDelivery` in the API). `recordDelivery(targetId, result)` saves what `sendWebhook`/`sendEmail` resolved to, so a failed delivery shows up for whoever can see the target: the organization's admins for an org target.

`targetsForEvent(orgId, eventType)` returns every target in the organization subscribed to that event, with the real, decrypted address or URL, ready to pass to `sendWebhook`/`sendEmail`. It is for the server only; never send its result to a client.

## Event types

| `type` | Sent when | Details in the event |
|---|---|---|
| `job.failed` | A job ends with a failing return code | `job`: the shared job shape from [api.md](api.md) |
| `chain.failed` | A chain stops on a failed step | `chain` |
| `chain.completed` | Every step of a chain succeeded | `chain` |
| `schedule.failed` | A schedule could not submit its job | `schedule` |

Every event also has `occurredAt` (ISO 8601).

## When events fire

`server/lib/notification-events.js` turns what happens into events and sends each one to the saved targets of the organization it happened in (the organization of the environment the job, chain or schedule belongs to).

| Event | Fires when | Not when |
|---|---|---|
| `job.failed` | A job submitted through Spoolify reaches `OUTPUT` with a failing return code: `CC 0005` or higher, `ABEND …`, `JCL ERROR`, `SEC ERROR`, or none | The job passed (`CC 0000` to `CC 0004`, the same rule chains use), or was `CANCELED` (someone chose that), or was not submitted through Spoolify |
| `chain.failed`, `chain.completed` | A chain ends by itself: a step failed or could not be submitted, or every step passed | The chain was canceled, or was marked failed because the server restarted |
| `schedule.failed` | A schedule's fire could not submit its job (the same message as the schedule's `lastError`) | The job was submitted and then failed. That is a `job.failed` |

- **Once only.** A job is reported when it first reaches `OUTPUT`, which the job stream, `GET /api/jobs`, `GET /api/jobs/:id`, chain polling and, with nobody watching, the background job watcher (every 5 s, `server/lib/job-watcher.js`) all notice. Looking at it again later reports nothing. Jobs that a chain or schedule submitted fire `job.failed` as well as the chain's or schedule's own event, so a target subscribed to both hears about both.
- **Who hears about it.** Every `org` target in the organization that subscribes to the event. A `user` target only hears about its creator's own jobs, chains and schedules, so a personal alert is never about someone else's work. An event with no owner reaches `org` targets only.
- **The job's `owner`** in the event is the Spoolify user who submitted it, not the shared mainframe account.
- **A chain's `name`** in the event is its step names joined with `→`, since chains have no name of their own.
- **The result is saved.** Each delivery's final result is saved on its target (`lastDelivery`), so a target whose webhook keeps failing, or an email target with no `SMTP_URL`, shows up for the admins who can see it.

### Never blocking

Finding the targets and sending run on a later tick of the server (`setImmediate`), after the job's status is saved and the stream has written it to its listeners. A webhook that never answers only holds up its own retries. The stream, job submission, chains and schedules carry on, and one slow target doesn't hold up the others. Every hook is wrapped so a bug in notification code can't break a status update, a chain or a schedule.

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

`sendWebhook(url, event, { targetId })` and `sendEmail(to, event, { targetId })` never throw and never makes its caller wait on the endpoint. It returns a promise for the final result, which callers may ignore. All waiting happens on timers, so a slow or broken webhook or mail server only holds up its own retries, never job submission or `GET /api/stream` (the PRD §8 isolation rule, kept by [When events fire](#when-events-fire)).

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
