import { recordDelivery, targetsForEvent } from "./notification-targets.js";
import { sendEmail, sendWebhook } from "./notifications.js";

// Turns things that happen (a job fails, a chain stops, a schedule can't submit)
// into notifications (SPOOL-45, FR-21, PRD §8). docs/notifications.md explains
// the rules; the sending itself is notifications.js and the saved targets are
// notification-targets.js.

// A job that ended with a failing return code. Same rule as a chain step (CC 0000
// to CC 0004 pass; JCL ERROR, ABEND and anything else fail), except CANCELED:
// someone chose that, so it is not a failure worth an alert.
export function isFailedJob(job) {
  if (job.status !== "OUTPUT" || job.returnCode === "CANCELED") return false;
  const match = /^CC\s*(\d{1,4})$/.exec(job.returnCode ?? "");
  return match === null || Number(match[1]) > 4;
}

const occurredAt = () => new Date().toISOString();

// owner is the Spoolify user who submitted the job. z/OSMF reports every job under
// the environment's shared mainframe account, so the job's own owner is replaced.
export function jobFailedEvent(job, owner) {
  return { type: "job.failed", occurredAt: occurredAt(), job: { ...job, owner: owner ?? job.owner } };
}

// A chain has no name of its own, so the message uses its step names.
export function chainEvent(chain) {
  const names = chain.steps.map((step) => step.name).filter(Boolean);
  const name = names.length > 0 ? names.join(" → ") : `chain ${chain.id.slice(0, 8)}`;
  return {
    type: chain.status === "succeeded" ? "chain.completed" : "chain.failed",
    occurredAt: occurredAt(),
    chain: { ...chain, name },
  };
}

export function scheduleFailedEvent(schedule) {
  return { type: "schedule.failed", occurredAt: occurredAt(), schedule };
}

// Who the event is about, for personal targets.
const ownerOf = (event) => event.job?.owner ?? event.chain?.owner ?? event.schedule?.owner ?? null;

// Returns notify(orgId, event): sends the event to every saved target in that
// organization that subscribes to its type, and saves each result on the target.
//
// - An "org" target hears about every event in its organization. A "user" target
//   only hears about its creator's own jobs, chains and schedules.
// - notify never throws and never makes its caller wait: the lookup and every send
//   run on a later tick, and a slow or broken endpoint only holds up its own
//   retries (PRD §8: a flaky webhook must never delay a job or the stream).
//   The promise it returns settles once every send is over; callers may ignore it.
//
// The other options exist so tests can use fakes and short waits.
export function createNotifier({
  findTargets = targetsForEvent,
  record = recordDelivery,
  webhook = sendWebhook,
  email = sendEmail,
  sendOptions = {},
} = {}) {
  async function dispatch(orgId, event) {
    const owner = ownerOf(event);
    const targets = (await findTargets(orgId, event.type)).filter(
      (target) => target.scope === "org" || (owner !== null && target.createdBy === owner)
    );

    await Promise.allSettled(
      targets.map(async (target) => {
        const send = target.kind === "email" ? email : webhook;
        const result = await send(target.target, event, { targetId: target.id, ...sendOptions });
        try {
          await record(orgId, target.id, result);
        } catch (err) {
          console.error(`Notification ${event.type} to ${target.id}: result not saved (${err.message})`);
        }
      })
    );
  }

  return function notify(orgId, event) {
    return new Promise((resolve) => {
      setImmediate(() => {
        dispatch(orgId, event)
          .catch((err) => console.error(`Notification ${event.type} not sent: ${err.message}`))
          .finally(resolve);
      });
    });
  };
}
