import express from "express";
import { hasRole } from "../lib/auth.js";
import { EnvironmentError } from "../lib/environments.js";
import { EVENT_TYPES } from "../lib/notifications.js";

// POST /api/notifications and GET /api/notifications (SPOOL-42, FR-21, PRD §9.4,
// §10). Mounted by both servers, each with its own store (notification-targets.js,
// or the mock's in-memory one) and its own currentUser(req) (see org-routes.js).
//
// Targets always belong to the caller's own organization (currentUser(req).orgId),
// never one named by the client (NFR-03).
// - scope "org": the organization's target. Created and seen by its admins.
// - scope "user": the creator's own. Created by an operator or admin, and seen
//   only by its creator, admins included.
// A platform admin counts as an admin. Viewers can do neither (FR-19).

const KINDS = ["email", "webhook"];
const SCOPES = ["org", "user"];
const FIELDS = new Set(["scope", "kind", "target", "events"]);
// Deliberately loose: one @, no spaces, a dot in the domain. The mail server
// has the final say.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const fail = (status, message) => {
  throw new EnvironmentError(status, message);
};

function readBody(req) {
  if (!req.is("application/json")) fail(415, "Content-Type must be application/json");
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) fail(400, "Body must be a JSON object");
  const unknown = Object.keys(body).find((key) => !FIELDS.has(key));
  if (unknown) fail(400, `Unknown field: ${unknown}`);
  return body;
}

function parseTarget(kind, value) {
  const target = typeof value === "string" ? value.trim() : "";
  if (kind === "email") {
    if (target.length > 254 || !EMAIL.test(target)) fail(400, "target must be an email address");
    return target;
  }
  let url;
  try {
    url = new URL(target);
  } catch {
    fail(400, "target must be an https webhook URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || target.length > 2048) {
    fail(400, "target must be an https webhook URL of at most 2048 characters, with no user name or password");
  }
  return url.href;
}

function parseEvents(value) {
  const list = `one or more of ${EVENT_TYPES.join(", ")}`;
  if (!Array.isArray(value) || value.length === 0) fail(400, `events must be a list of ${list}`);
  const unknown = value.find((type) => !EVENT_TYPES.includes(type));
  if (unknown !== undefined) fail(400, `Unknown event type: ${unknown}. events must be ${list}`);
  return EVENT_TYPES.filter((type) => value.includes(type));
}

function parseNewTarget(body) {
  if (!SCOPES.includes(body.scope)) fail(400, 'scope must be "org" or "user"');
  if (!KINDS.includes(body.kind)) fail(400, 'kind must be "email" or "webhook"');
  return {
    scope: body.scope,
    kind: body.kind,
    target: parseTarget(body.kind, body.target),
    events: parseEvents(body.events),
  };
}

const route = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    if (err instanceof EnvironmentError) {
      if (err.status >= 500) console.error(err.message);
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }
};

export function createNotificationRouter(store, { currentUser }) {
  const router = express.Router();

  // The caller, if they have at least minRole in their own organization.
  function userWithRole(req, minRole) {
    const user = currentUser(req);
    if (!user) fail(401, "Not logged in");
    if (!user.platformAdmin && !hasRole(user.role, minRole)) {
      fail(403, `This needs the ${minRole} role in your organization`);
    }
    return user;
  }

  const isAdmin = (user) => user.platformAdmin || hasRole(user.role, "admin");

  router.post(
    "/api/notifications",
    route((req, res) => {
      // Operators may only make their own targets, so check that before reading the body.
      const user = userWithRole(req, "operator");
      const fields = parseNewTarget(readBody(req));
      if (fields.scope === "org" && !isAdmin(user)) {
        fail(403, 'A target with scope "org" needs the admin role in your organization');
      }
      const target = store.createTarget({ ...fields, orgId: user.orgId, createdBy: user.username });
      res.status(201).json(target);
    })
  );

  router.get(
    "/api/notifications",
    route((req, res) => {
      const user = userWithRole(req, "operator");
      res.json(store.listTargets(user.orgId, user.username, isAdmin(user)));
    })
  );

  return router;
}
