// Every route on the real server that changes something, with a request a permitted
// user could send. Shared by rbac.test.js and cross-org.test.js, which fails if
// index.js registers a write route that isn't listed here (SPOOL-41, Gate T2).

export const JCL = "//HELLO JOB (ACCT),'TEST'\n//STEP1 EXEC PGM=IEFBR14\n";
export const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();

export const environmentBody = (name) => ({
  name,
  // Nothing listens here, so the registration check finds it unreachable at once.
  zosmfBaseUrl: "https://127.0.0.1:9",
  username: "Z12345",
  password: "Zosmf-Secret-42",
});

// Anyone may call these: they only start or end the caller's own session.
export const OPEN_WRITES = ["POST /api/login", "POST /api/logout"];

// Each entry is [method, route pattern, path, body].
export function writeRoutes({ scheduleId, chainId, orgId, jobId = "JOB00001", historyId = 999999, username = "OPER1", keyId = "key_00000000" }) {
  return {
    jobs: [
      ["POST", "/api/jobs", "/api/jobs", { jcl: JCL }],
      ["DELETE", "/api/jobs/:id", `/api/jobs/${jobId}`],
    ],
    schedulesAndChains: [
      ["POST", "/api/schedules", "/api/schedules", { name: "nightly", jcl: JCL, runAt: inAnHour() }],
      ["PATCH", "/api/schedules/:id", `/api/schedules/${scheduleId}`, { enabled: false }],
      ["DELETE", "/api/schedules/:id", `/api/schedules/${scheduleId}`],
      ["POST", "/api/chains", "/api/chains", { steps: [{ jcl: JCL }] }],
      ["POST", "/api/chains/:id/cancel", `/api/chains/${chainId}/cancel`],
    ],
    history: [["DELETE", "/api/history/:id", `/api/history/${historyId}`]],
    ai: [
      ["POST", "/api/jobs/:id/explain", `/api/jobs/${jobId}/explain`],
      ["POST", "/api/jobs/:id/suggest-fix", `/api/jobs/${jobId}/suggest-fix`],
    ],
    notifications: [
      [
        "POST",
        "/api/notifications",
        "/api/notifications",
        { scope: "user", kind: "email", target: "alerts@example.com", events: ["job.failed"] },
      ],
    ],
    management: [
      ["POST", "/api/orgs/:id/environments", `/api/orgs/${orgId}/environments`, environmentBody("mgmt")],
      ["PATCH", "/api/orgs/:id", `/api/orgs/${orgId}`, { aiEnabled: true }],
      ["PATCH", "/api/users/:username", `/api/users/${username}`, { role: "operator" }],
      ["POST", "/api/keys", "/api/keys", { name: "ci", role: "operator" }],
      ["DELETE", "/api/keys/:id", `/api/keys/${keyId}`],
      ["POST", "/api/orgs", "/api/orgs", { name: "Another org" }],
    ],
  };
}

export const WRITE_PATTERNS = Object.values(writeRoutes({}))
  .flat()
  .map(([method, pattern]) => [method, pattern]);
