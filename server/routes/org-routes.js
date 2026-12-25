import express from "express";
import { hasRole } from "../lib/auth.js";
import { EnvironmentError } from "../lib/environments.js";

// Organizations and environments (SPOOL-38, PRD §9.1, §9.2, §10). Mounted by both
// servers, each with its own store (environments.js, or the mock's in-memory one)
// and its own currentUser(req), which returns { username, platformAdmin, roles }
// (roles maps each organization the user belongs to onto their role there) or null.
//
// Only platform admins create organizations. Registering an environment needs the
// admin role in that organization (SPOOL-39), or a platform admin, and so does
// turning its AI assist on or off (SPOOL-77). Anyone who isn't
// a member gets 404 for the organization, so the response doesn't reveal which
// organization IDs exist (NFR-03); a member without the role gets 403.

const ORG_ID = /^org_[a-z0-9]{1,32}$/;
const MAINFRAME_USER = /^[A-Z@#$][A-Z0-9@#$]{0,7}$/;
const ORG_FIELDS = new Set(["name"]);
const ORG_SETTINGS = new Set(["aiEnabled"]);
const ENVIRONMENT_FIELDS = new Set(["name", "zosmfBaseUrl", "username", "password"]);

const fail = (status, message) => {
  throw new EnvironmentError(status, message);
};

function readBody(req, allowed) {
  if (!req.is("application/json")) fail(415, "Content-Type must be application/json");
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) fail(400, "Body must be a JSON object");
  const unknown = Object.keys(body).find((key) => !allowed.has(key));
  if (unknown) fail(400, `Unknown field: ${unknown}`);
  return body;
}

function parseName(value, max) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    fail(400, `name must be a nonempty string of at most ${max} characters`);
  }
  return value.trim();
}

// Only an https origin: credentials are sent to it on every check.
function parseBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(400, "zosmfBaseUrl must be an https URL, e.g. https://zosmf.example.com:443");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    fail(400, "zosmfBaseUrl must be an https URL with only a host and optional port");
  }
  return url.origin;
}

function parseEnvironment(body) {
  const username = typeof body.username === "string" ? body.username.trim().toUpperCase() : "";
  if (!MAINFRAME_USER.test(username)) fail(400, "username must be a mainframe user ID of 1-8 characters");
  if (typeof body.password !== "string" || !body.password || body.password.length > 100) {
    fail(400, "password must be a nonempty string of at most 100 characters");
  }
  return {
    name: parseName(body.name, 50),
    zosmfBaseUrl: parseBaseUrl(body.zosmfBaseUrl),
    username,
    password: body.password,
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

export function createOrgRouter(store, { currentUser }) {
  const router = express.Router();

  async function requireUser(req) {
    const user = await currentUser(req);
    if (!user) fail(401, "Not logged in");
    return user;
  }

  async function requirePlatformAdmin(req) {
    const user = await requireUser(req);
    if (!user.platformAdmin) fail(403, "Only a platform admin can do this");
    return user;
  }

  // The organization in the path, if the user may see it.
  async function visibleOrg(req, user) {
    const { id } = req.params;
    const visible = ORG_ID.test(id) && (user.platformAdmin || Object.hasOwn(user.roles, id));
    const org = visible ? await store.getOrganization(id) : null;
    if (!org) fail(404, "Organization not found");
    return org;
  }

  // The organization in the path, if the user has at least minRole in it.
  async function orgWithRole(req, minRole) {
    const user = await requireUser(req);
    const org = await visibleOrg(req, user);
    if (!user.platformAdmin && !hasRole(user.roles[org.id], minRole)) {
      fail(403, `This needs the ${minRole} role in this organization`);
    }
    return org;
  }

  router.get(
    "/api/orgs",
    route(async (req, res) => {
      const user = await requireUser(req);
      const organizations = user.platformAdmin
        ? await store.listOrganizations()
        : (await Promise.all(Object.keys(user.roles).map((id) => store.getOrganization(id)))).filter(Boolean);
      res.json(organizations.map((org) => ({ ...org, role: user.roles[org.id] ?? null })));
    })
  );

  router.post(
    "/api/orgs",
    route(async (req, res) => {
      await requirePlatformAdmin(req);
      const name = parseName(readBody(req, ORG_FIELDS).name, 100);
      const org = await store.createOrganization(name);
      res.status(201).location(`/api/orgs/${org.id}`).json(org);
    })
  );

  router.get(
    "/api/orgs/:id",
    route(async (req, res) => {
      res.json(await visibleOrg(req, await requireUser(req)));
    })
  );

  router.patch(
    "/api/orgs/:id",
    route(async (req, res) => {
      const org = await orgWithRole(req, "admin");
      const { aiEnabled } = readBody(req, ORG_SETTINGS);
      if (typeof aiEnabled !== "boolean") fail(400, "aiEnabled must be true or false");
      res.json(await store.setAiEnabled(org.id, aiEnabled));
    })
  );

  router.get(
    "/api/orgs/:id/environments",
    route(async (req, res) => {
      const org = await visibleOrg(req, await requireUser(req));
      res.json(await store.listEnvironments(org.id));
    })
  );

  router.post(
    "/api/orgs/:id/environments",
    route(async (req, res) => {
      const org = await orgWithRole(req, "admin");
      const environment = await store.createEnvironment(org.id, parseEnvironment(readBody(req, ENVIRONMENT_FIELDS)));
      res.status(201).json(environment);
    })
  );

  return router;
}
