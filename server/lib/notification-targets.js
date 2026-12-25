import { randomBytes } from "node:crypto";
import {
  insertNotificationTarget,
  listNotificationTargets,
  listNotificationTargetsForEvent,
  recordNotificationDelivery,
} from "./db.js";
import { EnvironmentError, decryptCredentials, encryptCredentials } from "./environments.js";

// Notification targets for the real server (SPOOL-42, FR-21, PRD §9.4): where an
// event's notification goes. The routes are in routes/notification-routes.js;
// delivery is notifications.js. docs/notifications.md explains the model.
//
// The email address or webhook URL is encrypted at rest with SPOOLIFY_SECRET_KEY,
// like environment credentials, because Slack, Discord and Teams webhook URLs
// carry their secret in the path (NFR-06). The API only ever shows targetHint.

export const newTargetId = () => `nt_${randomBytes(4).toString("hex")}`;

// What the API shows instead of the target: an email address in full, a webhook
// URL as its origin only ("https://hooks.slack.com/…"), since any part of its path
// may be the secret.
export function targetHint(kind, target) {
  return kind === "email" ? target : `${new URL(target).origin}/…`;
}

// The PRD §9.4 shape, plus scope, createdAt and the latest delivery result.
export function toApiTarget(row) {
  return {
    id: row.id,
    orgId: row.org_id,
    scope: row.scope,
    kind: row.kind,
    target: row.target_hint,
    events: JSON.parse(row.events),
    createdBy: row.created_by,
    createdAt: row.created_at,
    lastDelivery: row.last_status
      ? { status: row.last_status, attempts: row.last_attempts, error: row.last_error, at: row.last_delivery_at }
      : null,
  };
}

// encryptCredentials only fails this way when the key is missing or malformed, and
// its message talks about environments, so say what couldn't be saved here.
function encryptTarget(id, target) {
  try {
    return encryptCredentials(id, { target });
  } catch (err) {
    if (!(err instanceof EnvironmentError)) throw err;
    throw new EnvironmentError(
      500,
      "Notification targets can't be saved: set SPOOLIFY_SECRET_KEY in server/.env to 64 hex characters (docs/environments.md)."
    );
  }
}

// The store the routes use. The mock server has its own, in memory, with the same methods.
export function createNotificationTargetStore() {
  return {
    // fields: orgId, scope, kind, target, events, createdBy (all already checked).
    async createTarget({ orgId, scope, kind, target, events, createdBy }) {
      const id = newTargetId();
      const row = await insertNotificationTarget({
        id,
        orgId,
        scope,
        kind,
        target: encryptTarget(id, target),
        targetHint: targetHint(kind, target),
        events,
        createdBy,
      });
      return toApiTarget(row);
    },

    async listTargets(orgId, username, includeOrg) {
      return (await listNotificationTargets(orgId, username, includeOrg)).map(toApiTarget);
    },
  };
}

// For delivery (notification-events.js): every target in the organization subscribed to eventType,
// with the real, decrypted address or URL. Never send this to a client.
export async function targetsForEvent(orgId, eventType) {
  return (await listNotificationTargetsForEvent(orgId, eventType)).map((row) => ({
    id: row.id,
    scope: row.scope,
    kind: row.kind,
    target: decryptCredentials(row.id, row.target).target,
    createdBy: row.created_by,
  }));
}

// Saves what sendWebhook/sendEmail resolved to, so the result shows up on
// GET /api/notifications as lastDelivery. Its lastError already has secrets removed.
export async function recordDelivery(orgId, targetId, result) {
  const row = await recordNotificationDelivery(orgId, targetId, result);
  return row ? toApiTarget(row) : null;
}
