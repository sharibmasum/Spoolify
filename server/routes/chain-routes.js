import express from "express";
import { defaultEnvironment } from "../lib/environment-scope.js";
import { ChainError } from "../lib/jobChains.js";

// Same JOB statement rule as schedules; its job name becomes the step's name.
const JOB_STATEMENT = /^\/\/([A-Z@#$][A-Z0-9@#$]{0,7})[ \t]+JOB(?:[ \t,]|$)/im;
const CHAIN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_STEPS = 20;

// stepFields: extra per-step fields this server accepts, each mapped to a
// function returning an error message or null (the mock's mockResult).
function parseSteps(body, stepFields) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ChainError(400, "Body must be a JSON object");
  }
  const unknown = Object.keys(body).find((key) => key !== "steps");
  if (unknown) throw new ChainError(400, `Unknown field: ${unknown}`);

  const { steps } = body;
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS) {
    throw new ChainError(400, `steps must be an array of 1 to ${MAX_STEPS} JCL strings`);
  }

  return steps.map((entry, index) => {
    const label = `Step ${index + 1}`;
    // A step is a JCL string, or an object with jcl plus this server's extra fields.
    const step = typeof entry === "string" ? { jcl: entry } : entry;
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      throw new ChainError(400, `${label} must be a JCL string`);
    }
    for (const [key, value] of Object.entries(step)) {
      if (key === "jcl") continue;
      if (!stepFields[key]) throw new ChainError(400, `${label} has an unknown field: ${key}`);
      const error = stepFields[key](value);
      if (error) throw new ChainError(400, `${label}: ${error}`);
    }

    const jobStatement = typeof step.jcl === "string" ? JOB_STATEMENT.exec(step.jcl) : null;
    if (!jobStatement) throw new ChainError(400, `${label}: jcl must be a string containing a valid JOB statement`);
    return { ...step, name: jobStatement[1].toUpperCase() };
  });
}

function parseId(req) {
  if (!CHAIN_ID.test(req.params.id)) throw new ChainError(404, "Chain not found");
  return req.params.id;
}

const route = (handler) => (req, res) => {
  try {
    handler(req, res);
  } catch (err) {
    if (!(err instanceof ChainError)) throw err;
    res.status(err.status).json({ error: err.message });
  }
};

// Mounted by both servers; each passes its own runner (see jobChains.js).
// read and write are the environment scopes from lib/environment-scope.js: they
// set req.environment, the one environment every route works in (SPOOL-40).
// write also gates the routes that change things and sets req.username, the
// chain's owner. The mock's write needs no login.
export function createChainRouter(
  chains,
  { read = defaultEnvironment, write = defaultEnvironment, stepFields = {} } = {}
) {
  const router = express.Router();

  router.post(
    "/api/chains",
    write,
    route((req, res) => {
      if (!req.is("application/json")) throw new ChainError(415, "Content-Type must be application/json");
      const { id: environmentId, orgId } = req.environment;
      const steps = parseSteps(req.body, stepFields);
      const chain = chains.create({ steps, owner: req.username ?? null, environmentId, orgId });
      // 202: the chain runs in the background; poll GET /api/chains/:id for progress.
      res.status(202).location(`/api/chains/${chain.id}`).json(chain);
    })
  );

  router.get("/api/chains", read, (req, res) => {
    res.json(chains.list(req.environment.id));
  });

  router.get(
    "/api/chains/:id",
    read,
    route((req, res) => {
      res.json(chains.get(parseId(req), req.environment.id));
    })
  );

  router.get(
    "/api/chains/:id/history",
    read,
    route((req, res) => {
      res.json(chains.history(parseId(req), req.environment.id));
    })
  );

  router.post(
    "/api/chains/:id/cancel",
    write,
    route((req, res) => {
      res.json(chains.cancel(parseId(req), req.environment.id));
    })
  );

  return router;
}
