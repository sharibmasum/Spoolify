import { clearCallback, listDueCallbacks } from "./db.js";
import { EnvironmentError, decryptCredentials, encryptCredentials } from "./environments.js";
import { parseHttpsUrl, postWithRetries } from "./notifications.js";

// The optional callbackUrl on POST /api/jobs (SPOOL-53, FR-26): when the job ends, its
// final job object is POSTed to that URL, so a pipeline doesn't have to poll.
// docs/ci-integration.md explains it.
//
// The URL can carry a secret, like a webhook URL, so it is encrypted at rest, never
// returned by the API and never logged (NFR-06).

// Returns the URL, or null when none was given. Throws a 400 for anything else.
export function parseCallbackUrl(value) {
  if (value === undefined) return null;
  const url = parseHttpsUrl(value);
  if (!url) {
    throw new EnvironmentError(
      400,
      "callbackUrl must be an https URL of at most 2048 characters, with no user name or password"
    );
  }
  return url;
}

// The job has no ID yet when its URL is encrypted, so it is bound to its environment.
const boundTo = (environmentId) => `callback:${environmentId}`;

export const encryptCallbackUrl = (environmentId, url) => encryptCredentials(boundTo(environmentId), { url });

// The real server's callbacks, saved with the job's history row so a restart doesn't
// lose one. The mock keeps its own in memory, with the same methods.
export function createCallbackStore(source) {
  return {
    due: async () =>
      (await listDueCallbacks(source)).map(({ id, job, callback }) => ({
        id,
        job,
        url: () => decryptCredentials(boundTo(job.environmentId), callback).url,
      })),
    done: clearCallback,
  };
}

// Returns sendDue(), which sends every callback whose job has ended and that isn't
// already being sent. Call it when a job ends, and once at startup for any that a
// restart interrupted.
//
// It never throws or makes its caller wait: a slow endpoint only holds up its own
// retries. A callback is forgotten once it is delivered or out of retries, so it is
// sent once per job; only a restart in the middle of sending can repeat one.
export function createCallbackSender(store, sendOptions = {}) {
  // Never emptied: a look at what is due can still list a callback that was finished
  // while the look was under way, and it must not go out twice.
  const started = new Set();

  async function send({ id, job, url }) {
    try {
      await postWithRetries(url(), job, { label: `Callback for ${job.id}`, ...sendOptions });
    } catch (err) {
      console.error(`Callback for ${job.id}: not sent (${err.message})`);
    }
    try {
      await store.done(id);
    } catch (err) {
      console.error(`Callback for ${job.id}: could not mark it as done (${err.message})`);
    }
  }

  return function sendDue() {
    setImmediate(async () => {
      try {
        for (const callback of await store.due()) {
          if (started.has(callback.id)) continue;
          started.add(callback.id);
          send(callback);
        }
      } catch (err) {
        console.error(`Callbacks not sent: ${err.message}`);
      }
    });
  };
}
