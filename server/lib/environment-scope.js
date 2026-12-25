import { hasRole } from "./auth.js";
import { DEFAULT_ENVIRONMENT_ID, DEFAULT_ORG_ID } from "./db.js";
import { asyncHandler } from "./error-handler.js";

// Environment routing (SPOOL-40, FR-20, PRD §9.5). Every job, schedule, chain and
// history route works inside one environment: the one the request names with
// environmentId (in the JSON body or the query string), or, when it names none,
// the only environment of the caller's organization. docs/environments.md has
// the rules; this file is where they are enforced, for both servers.
//
// store: { getEnvironment(id), listEnvironments(orgId) }, each returning the
// PRD §9.2 shape (only id and orgId are used). currentUser(req): as in auth.js.

const ENVIRONMENT_ID = /^env_[a-z0-9]{1,32}$/;

class ScopeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const fail = (status, message) => {
  throw new ScopeError(status, message);
};

// A real server whose default organization has no environment yet (no
// SPOOLIFY_SECRET_KEY, so server/.env was never registered) still has the
// env_default that migration 8 gave its old rows. History, schedules and chains
// stay readable there; job routes report the missing environment (mainframe.js).
const UNREGISTERED_DEFAULT = { id: DEFAULT_ENVIRONMENT_ID, orgId: DEFAULT_ORG_ID };

export function createEnvironmentScope({ store, currentUser }) {
  async function environmentsOf(orgId) {
    const environments = await store.listEnvironments(orgId);
    return environments.length === 0 && orgId === DEFAULT_ORG_ID ? [UNREGISTERED_DEFAULT] : environments;
  }

  async function findEnvironment(id) {
    const environment = await store.getEnvironment(id);
    if (environment) return environment;
    if (id !== DEFAULT_ENVIRONMENT_ID) return undefined;
    return (await environmentsOf(DEFAULT_ORG_ID)).find((env) => env.id === id);
  }

  // Without a login, only the default organization's environments are visible,
  // as they were before organizations existed (NFR-01). Anyone else's is 404,
  // not 403, so environment IDs can't be probed (NFR-03).
  function canSee(user, environment) {
    if (!user) return environment.orgId === DEFAULT_ORG_ID;
    return user.platformAdmin || Object.hasOwn(user.roles, environment.orgId);
  }

  function requestedId(req) {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null;
    const value = body?.environmentId ?? req.query.environmentId;
    // Routers check bodies for unknown fields; this one has been handled.
    if (body) delete body.environmentId;
    if (value === undefined) return undefined;
    if (typeof value !== "string") fail(400, "environmentId must be a string");
    return value;
  }

  async function resolve(req, user) {
    const id = requestedId(req);
    if (id !== undefined) {
      const environment = ENVIRONMENT_ID.test(id) ? await findEnvironment(id) : undefined;
      if (!environment || !canSee(user, environment)) fail(404, "Environment not found");
      return environment;
    }
    const environments = await environmentsOf(user ? user.orgId : DEFAULT_ORG_ID);
    if (environments.length === 0) {
      fail(409, "Your organization has no environment yet. An admin registers one with POST /api/orgs/:id/environments.");
    }
    if (environments.length > 1) {
      fail(400, "environmentId is required: your organization has more than one environment");
    }
    return environments[0];
  }

  // Middleware. Sets req.environment to { id, orgId }. With minRole, the caller
  // must be logged in (401) and hold at least that role in the environment's
  // organization (403); req.username is then set for the handler, as the owner
  // of what it creates. Without minRole, anyone who can see the environment passes.
  return function scope(minRole = null) {
    return asyncHandler(async (req, res, next) => {
      try {
        const user = await currentUser(req);
        if (minRole && !user) fail(401, "Not logged in");
        const { id, orgId } = await resolve(req, user);
        if (minRole && !hasRole(user.roles[orgId], minRole)) {
          fail(403, `This needs the ${minRole} role in this environment's organization`);
        }
        req.environment = { id, orgId };
        if (minRole) req.username = user.username;
      } catch (err) {
        if (!(err instanceof ScopeError)) throw err;
        return res.status(err.status).json({ error: err.message });
      }
      next();
    });
  };
}

// The environment the request works in, as the functions in db.js, scheduler.js and
// jobChains.js take it. Needs one of the middlewares above or below.
export const scopeOf = (req) => ({ environmentId: req.environment.id, orgId: req.environment.orgId });

// For routers mounted without a scope (unit tests): the default environment.
export function defaultEnvironment(req, res, next) {
  req.environment = { id: DEFAULT_ENVIRONMENT_ID, orgId: DEFAULT_ORG_ID };
  next();
}
