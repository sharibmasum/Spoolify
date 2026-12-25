import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

// RA-01 (FR-14): the behaviors only the mock server has (mockResult,
// mockStreamStopped), and a parity check that the mock and the real server
// return the same job and history shapes for the same input, which is what
// lets the UI not tell them apart (CLAUDE.md's dual-mode-backend rule).
//
// The mock runs as its own process, as in `npm run mock`. The real server
// (index.js) runs in this process against a fake z/OSMF: only the Zowe SDK is
// replaced, so its routes and toApiJob are the real code. dotenv is stubbed so
// the test never reads server/.env.

// docs/api.md "Shared job shape" and "History entry shape".
// environmentId: PRD §9.5 (SPOOL-40).
const JOB_FIELDS = ["id", "jobId", "name", "owner", "status", "returnCode", "environmentId"];
// docs/api.md "Running the real server": job objects also include jobName.
const REAL_ONLY_JOB_FIELDS = ["jobName"];
const HISTORY_FIELDS = [
  ...JOB_FIELDS,
  "historyId",
  "submittedAt",
  "finishedAt",
  "chainId",
  "chainStep",
  "archivedAt",
  "idReused",
];
// docs/api.md §1: the values mockResult accepts, and the default.
const MOCK_RESULTS = ["CC 0000", "CC 0008", "JCL ERROR", "ABEND S0C7"];
// Mock jobs go INPUT -> ACTIVE -> OUTPUT about 3 s apart.
const MOCK_RUN_TIMEOUT_MS = 15000;

// A fake z/OSMF: jobs keyed by JES ID, in z/OSMF's own field names.
const zosmf = vi.hoisted(() => ({ jobs: new Map(), next: 70001 }));
vi.mock("dotenv/config", () => ({}));
// Spool content is read through the core SDK's REST client.
vi.mock("@zowe/core-for-zowe-sdk", async (importOriginal) => ({
  ...(await importOriginal()),
  ZosmfRestClient: { getExpectString: async () => "IEF142I STEP1" },
}));
vi.mock("@zowe/zos-jobs-for-zowe-sdk", async (importOriginal) => ({
  JobsConstants: (await importOriginal()).JobsConstants,
  SubmitJobs: {
    submitJcl: vi.fn(async (session, jcl) => {
      const jobname = /^\/\/(\S+)\s+JOB/m.exec(jcl)[1].toUpperCase();
      const job = { jobname, jobid: `JOB${zosmf.next++}`, owner: "Z99999", status: "INPUT", retcode: null };
      zosmf.jobs.set(job.jobid, job);
      return { ...job };
    }),
  },
  GetJobs: {
    getStatus: vi.fn(async (session, jobname, jobid) => ({ ...zosmf.jobs.get(jobid) })),
    getJobsByParameters: vi.fn(async () => [...zosmf.jobs.values()].map((job) => ({ ...job }))),
    getSpoolFiles: vi.fn(async () => [{ id: 1, ddname: "JESMSGLG", stepname: "JES2" }]),
    getSpoolContent: vi.fn(async () => "IEF142I STEP1"),
  },
  CancelJobs: { cancelJob: vi.fn() },
}));

const serverDir = fileURLToPath(new URL("../", import.meta.url));
let mockProcess;
let mockUrl;
let realUrl;
let realCookie;

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startMock() {
  const port = await freePort();
  mockUrl = `http://127.0.0.1:${port}`;
  mockProcess = spawn(process.execPath, ["mock-server.js"], {
    cwd: serverDir,
    env: { ...process.env, MOCK_PORT: String(port), SPOOLIFY_DB: ":memory:" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  mockProcess.stderr.on("data", (chunk) => (output += chunk));
  mockProcess.stdout.on("data", (chunk) => (output += chunk));
  const started = new Promise((resolve, reject) => {
    mockProcess.stdout.on("data", () => output.includes("Mock server running") && resolve());
    mockProcess.once("exit", (code) => reject(new Error(`Mock server exited with ${code}. ${output}`)));
  });
  await Promise.race([
    started,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error(`Mock server did not start. ${output}`)), 10000)),
  ]);
}

// index.js listens as soon as it is imported and exports nothing, so the
// port comes from PORT and readiness from /api/health.
async function startReal() {
  const port = await freePort();
  realUrl = `http://127.0.0.1:${port}`;
  // The server registers server/.env's mainframe as the default environment at
  // startup (SPOOL-40), which needs SPOOLIFY_SECRET_KEY.
  Object.assign(process.env, {
    PORT: String(port),
    MAINFRAME_HOST: "zosmf.invalid",
    MAINFRAME_USER: "Z99999",
    MAINFRAME_PASSWORD: "unused",
    SPOOLIFY_SECRET_KEY: "ab".repeat(32),
  });

  const [{ default: bcrypt }, { saveUser, getEnvironment, setOrganizationAi }] = await Promise.all([
    import("bcryptjs"),
    import("../lib/db.js"),
  ]);
  await saveUser("TESTER", bcrypt.hashSync("parity-pass-123", 4));
  await setOrganizationAi("org_default", true); // as the mock starts (SPOOL-77)
  await import("../index.js");

  for (let tries = 0; ; tries += 1) {
    try {
      if ((await fetch(`${realUrl}/api/health`)).ok && (await getEnvironment("env_default"))) break;
    } catch {
      // not listening yet
    }
    if (tries > 150) throw new Error("Real server did not start or register its default environment");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const login = await fetch(`${realUrl}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "tester", password: "parity-pass-123" }),
  });
  expect(login.status).toBe(200);
  realCookie = login.headers.get("set-cookie").split(";")[0];
}

beforeAll(async () => {
  await Promise.all([startMock(), startReal()]);
}, 30000);

afterAll(async () => {
  if (mockProcess?.exitCode === null) {
    const exited = once(mockProcess, "exit");
    mockProcess.kill();
    await exited;
  }
});

async function getJson(url, init) {
  const response = await fetch(url, init);
  const body = await response.json();
  expect(response.ok, `${init?.method ?? "GET"} ${url} returned ${response.status}: ${JSON.stringify(body)}`).toBe(true);
  return body;
}

function submitToMock(body) {
  return fetch(`${mockUrl}/api/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function waitForMockOutput(id) {
  const deadline = Date.now() + MOCK_RUN_TIMEOUT_MS;
  const seen = [];
  for (;;) {
    const job = await getJson(`${mockUrl}/api/jobs/${id}`);
    if (seen.at(-1) !== job.status) seen.push(job.status);
    if (job.status === "OUTPUT") return { job, seen };
    if (Date.now() > deadline) throw new Error(`${id} did not reach OUTPUT; saw ${seen.join(" -> ")}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// Reads an SSE response until `done(text)` is true or `ms` passes, then disconnects.
async function readStream(url, ms, done = () => false) {
  const response = await fetch(url);
  expect(response.headers.get("content-type")).toMatch(/text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const timeout = setTimeout(() => reader.cancel(), ms);
  for (;;) {
    const { value, done: ended } = await reader.read().catch(() => ({ done: true }));
    if (ended) break;
    text += decoder.decode(value);
    if (done(text)) break;
  }
  clearTimeout(timeout);
  await reader.cancel().catch(() => {});
  return text;
}

const sorted = (keys) => [...keys].sort();
const kind = (value) => (value === null ? "null" : typeof value);

describe("mockResult on POST /api/jobs (mock only)", () => {
  test.concurrent(
    "no mockResult ends the job with the default CC 0000",
    async () => {
      const response = await submitToMock({ jcl: "//DEFRC JOB (ACCT)\n//S1 EXEC PGM=IEFBR14" });
      expect(response.status).toBe(201);
      const { job, seen } = await waitForMockOutput((await response.json()).id);
      expect(seen).toEqual(["INPUT", "ACTIVE", "OUTPUT"]);
      expect(job.returnCode).toBe("CC 0000");
    },
    MOCK_RUN_TIMEOUT_MS
  );

  test.concurrent.each(MOCK_RESULTS)(
    "mockResult %s ends the job with that returnCode",
    async (mockResult) => {
      const response = await submitToMock({ jcl: "//RCJOB JOB (ACCT)\n//S1 EXEC PGM=IEFBR14", mockResult });
      expect(response.status).toBe(201);
      const submitted = await response.json();
      expect(submitted.returnCode).toBeNull();

      const { job, seen } = await waitForMockOutput(submitted.id);
      expect(seen).toEqual(["INPUT", "ACTIVE", "OUTPUT"]);
      expect(job.returnCode).toBe(mockResult);
      // History records the same final code.
      const [entry] = (await getJson(`${mockUrl}/api/history?name=RCJOB`)).filter((e) => e.id === submitted.id);
      expect(entry.returnCode).toBe(mockResult);
    },
    MOCK_RUN_TIMEOUT_MS
  );

  test("an unknown mockResult is rejected with 400 and creates no job", async () => {
    const response = await submitToMock({ jcl: "//BADRC JOB (ACCT)\n//S1 EXEC PGM=IEFBR14", mockResult: "CC 0004" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Invalid mockResult");
    expect(await getJson(`${mockUrl}/api/jobs?name=BADRC`)).toEqual([]);
  });
});

describe("GET /api/stream?mockStreamStopped=true (mock only)", () => {
  test("sends the same stream-stopped event as the real server's rejected mainframe login", async () => {
    const mockText = await readStream(`${mockUrl}/api/stream?mockStreamStopped=true`, 5000, (text) =>
      text.includes("event: stream-stopped")
    );

    // The real server's path: lib/job-stream.js after z/OSMF rejects the login.
    const { createJobStream } = await import("../lib/job-stream.js");
    let realText = "";
    const request = new EventEmitter();
    createJobStream({
      getJobs: async () => {
        throw Object.assign(new Error("Unauthorized"), { errorCode: 401 });
      },
      record: () => {},
      pollMs: 1,
      heartbeatMs: 60000,
    }).handleStream(request, { set() {}, flushHeaders() {}, write: (chunk) => (realText += chunk) });
    await vi.waitFor(() => expect(realText).toContain("event: stream-stopped"));
    request.emit("close");

    const event = (text) => text.split("\n\n").find((block) => block.startsWith("event: stream-stopped"));
    expect(event(mockText)).toBeDefined();
    expect(event(mockText)).toBe(event(realText));
    expect(JSON.parse(event(mockText).split("data: ")[1]).error).toMatch(/Mainframe login failed/);
  });

  test("a stopped stream gets no job updates, while a normal stream does", async () => {
    const stopped = readStream(`${mockUrl}/api/stream?mockStreamStopped=true`, 1500);
    const normal = readStream(`${mockUrl}/api/stream`, 5000, (text) => text.includes('"name":"STOPPED"'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await submitToMock({ jcl: "//STOPPED JOB (ACCT)\n//S1 EXEC PGM=IEFBR14" })).status).toBe(201);

    expect(await normal).toContain('"name":"STOPPED"');
    const stoppedText = await stopped;
    expect(stoppedText).toContain("event: stream-stopped");
    expect(stoppedText).not.toContain("data: {\"id\"");
  });
});

describe("contract parity: mock and real server return the same shapes", () => {
  const JCL = "//PARITY JOB (ACCT),'PARITY'\n//S1 EXEC PGM=IEFBR14";

  // Fails, naming the field, if either side drops, renames or adds a field,
  // or if a shared field's type differs between the two.
  function expectSameJobShape(mockJob, realJob, label) {
    expect(sorted(Object.keys(mockJob)), `${label}: mock job fields`).toEqual(sorted(JOB_FIELDS));
    expect(sorted(Object.keys(realJob)), `${label}: real job fields`).toEqual(
      sorted([...JOB_FIELDS, ...REAL_ONLY_JOB_FIELDS])
    );
    for (const field of JOB_FIELDS) {
      expect(kind(realJob[field]), `${label}: type of ${field} (mock ${kind(mockJob[field])})`).toBe(
        kind(mockJob[field])
      );
    }
    expect(realJob.jobName, `${label}: real jobName must equal name`).toBe(realJob.name);
  }

  // The same input gives the same values, apart from the JES number each side
  // assigns. docs/api.md "Running the real server": the real GET routes report
  // the shared mainframe account as owner, so those pass sameOwner: false.
  function expectSameJobValues(mockJob, realJob, label, { sameOwner = true } = {}) {
    for (const job of [mockJob, realJob]) {
      expect(job.jobId, `${label}: jobId format`).toMatch(/^JOB\d{5}$/);
      expect(job.id, `${label}: id is name-jobId`).toBe(`${job.name}-${job.jobId}`);
    }
    const comparable = ({ name, owner, status, returnCode }) =>
      sameOwner ? { name, owner, status, returnCode } : { name, status, returnCode };
    expect(comparable(realJob), label).toEqual(comparable(mockJob));
  }

  test(
    "submit, get, list and history agree for the same job, before and after it finishes",
    async () => {
      const mockSubmitted = await getJson(`${mockUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jcl: JCL, owner: "TESTER" }),
      });
      const realSubmitted = await getJson(`${realUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: realCookie },
        body: JSON.stringify({ jcl: JCL }),
      });
      expectSameJobShape(mockSubmitted, realSubmitted, "POST /api/jobs");
      expectSameJobValues(mockSubmitted, realSubmitted, "POST /api/jobs");
      expect(mockSubmitted.status).toBe("INPUT");

      // Finish both: the mock on its own timer, the fake z/OSMF by hand.
      const { job: mockFinished } = await waitForMockOutput(mockSubmitted.id);
      Object.assign(zosmf.jobs.get(realSubmitted.jobId), { status: "OUTPUT", retcode: "CC 0000" });
      const realFinished = await getJson(`${realUrl}/api/jobs/${realSubmitted.id}`);
      expectSameJobShape(mockFinished, realFinished, "GET /api/jobs/:id");
      expectSameJobValues(mockFinished, realFinished, "GET /api/jobs/:id", { sameOwner: false });
      expect(realFinished.returnCode).toBe("CC 0000");
      expect(realFinished.owner, "real GET reports the mainframe account").toBe("Z99999");

      const mockList = await getJson(`${mockUrl}/api/jobs?name=PARITY`);
      const realList = await getJson(`${realUrl}/api/jobs?name=PARITY`);
      expect(mockList.length, "mock list must not be empty, or nothing is compared").toBeGreaterThan(0);
      expect(realList.length, "real list must not be empty, or nothing is compared").toBeGreaterThan(0);
      expectSameJobShape(mockList[0], realList[0], "GET /api/jobs");
      expectSameJobValues(mockList[0], realList[0], "GET /api/jobs", { sameOwner: false });

      const [mockEntry] = (await getJson(`${mockUrl}/api/history?name=PARITY`)).filter(
        (e) => e.id === mockSubmitted.id
      );
      const [realEntry] = (await getJson(`${realUrl}/api/history?name=PARITY`)).filter(
        (e) => e.id === realSubmitted.id
      );
      expect(mockEntry, "mock history entry for the job").toBeDefined();
      expect(realEntry, "real history entry for the job").toBeDefined();
      expect(sorted(Object.keys(mockEntry)), "mock history entry fields").toEqual(sorted(HISTORY_FIELDS));
      expect(sorted(Object.keys(realEntry)), "real history entry fields").toEqual(sorted(HISTORY_FIELDS));
      for (const field of HISTORY_FIELDS) {
        expect(kind(realEntry[field]), `history: type of ${field} (mock ${kind(mockEntry[field])})`).toBe(
          kind(mockEntry[field])
        );
      }
      const comparable = ({ name, owner, status, returnCode }) => ({ name, owner, status, returnCode });
      expect(comparable(realEntry), "history values").toEqual(comparable(mockEntry));
    },
    MOCK_RUN_TIMEOUT_MS
  );
});

describe("contract parity: roles (SPOOL-39)", () => {
  async function loginTo(base, username, password) {
    const res = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status, `${base} login ${username}`).toBe(200);
    return res.headers.get("set-cookie").split(";")[0];
  }

  // Both servers get the same calls; returns [mock, real] as { status, body }.
  async function both(cookies, method, path, body) {
    return Promise.all(
      [mockUrl, realUrl].map(async (base, i) => {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { cookie: cookies[i], ...(body ? { "content-type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: await res.json() };
      })
    );
  }

  test("GET /api/me and PATCH /api/users/:username agree", async () => {
    // On the real server PADM is the default organization's only admin. On the
    // mock everyone starts as an admin, and PVIEW is demoted below.
    const [{ default: bcrypt }, { saveUser }] = await Promise.all([import("bcryptjs"), import("../lib/db.js")]);
    await saveUser("PADM", bcrypt.hashSync("parity-pass-123", 4), { role: "admin" });
    await saveUser("PVIEW", bcrypt.hashSync("parity-pass-123", 4));
    const admin = await Promise.all([mockUrl, realUrl].map((base) => loginTo(base, "PADM", "parity-pass-123")));
    const viewer = await Promise.all([mockUrl, realUrl].map((base) => loginTo(base, "PVIEW", "parity-pass-123")));

    const [mockDemoted, realDemoted] = await both(admin, "PATCH", "/api/users/pview", { role: "viewer" });
    expect(realDemoted).toEqual({ status: 200, body: { username: "PVIEW", orgId: "org_default", role: "viewer" } });
    expect(mockDemoted).toEqual(realDemoted);

    const [mockMe, realMe] = await both(viewer, "GET", "/api/me");
    expect(realMe.body).toEqual({ username: "PVIEW", orgId: "org_default", role: "viewer" });
    expect(mockMe).toEqual(realMe);

    for (const [path, body, status] of [
      ["/api/users/PADM", { role: "operator" }, 409],
      ["/api/users/NOBODY", { role: "viewer" }, 404],
      ["/api/users/PVIEW", { role: "owner" }, 400],
    ]) {
      const [mockRes, realRes] = await both(admin, "PATCH", path, body);
      expect(realRes.status, `real PATCH ${path}`).toBe(status);
      expect(mockRes.status, `mock PATCH ${path}`).toBe(status);
    }
  });
});

describe("contract parity: environment routing (SPOOL-40)", () => {
  test("both servers answer the same for an environment that isn't there or isn't a string", async () => {
    for (const path of [
      "/api/jobs?environmentId=env_nosuch",
      "/api/history?environmentId=env_nosuch",
      "/api/schedules?environmentId=env_nosuch",
      "/api/chains?environmentId=env_nosuch",
      "/api/jobs?environmentId=a&environmentId=b",
    ]) {
      const [mockRes, realRes] = await Promise.all([fetch(`${mockUrl}${path}`), fetch(`${realUrl}${path}`)]);
      expect(realRes.status, `real ${path}`).toBe(path.includes("&") ? 400 : 404);
      expect(mockRes.status, `mock ${path}`).toBe(realRes.status);
    }
  });

  test("the mock keeps each environment's jobs, history, schedules and chains apart", async () => {
    // Every mock login is a platform admin, so it can make an organization and
    // an environment there, then work in it by naming it.
    const login = await fetch(`${mockUrl}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "ENVTEST", password: "x" }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const post = (path, body) =>
      getJson(`${mockUrl}${path}`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const org = await post("/api/orgs", { name: "Second team" });
    const env = await post(`/api/orgs/${org.id}/environments`, {
      name: "dev",
      zosmfBaseUrl: "https://dev.zosmf.example",
      username: "Z1",
      password: "p",
    });
    const job = await post("/api/jobs", { jcl: "//ENVJOB JOB (ACCT)\n//S1 EXEC PGM=IEFBR14", environmentId: env.id });
    const schedule = await post("/api/schedules", {
      jcl: "//ENVJOB JOB (ACCT)\n//S1 EXEC PGM=IEFBR14",
      cron: "0 2 * * *",
      environmentId: env.id,
    });
    const chain = await post("/api/chains", { steps: ["//ENVJOB JOB (ACCT)\n//S1 EXEC PGM=IEFBR14"], environmentId: env.id });
    expect([job.environmentId, schedule.environmentId, chain.environmentId]).toEqual([env.id, env.id, env.id]);

    const inEnv = (path) => getJson(`${mockUrl}${path}?environmentId=${env.id}`, { headers: { cookie } });
    const inDefault = (path) => getJson(`${mockUrl}${path}`);
    // The chain's step is a job in the same environment.
    const envJobs = await inEnv("/api/jobs");
    expect(envJobs.map((j) => j.id)).toContain(job.id);
    expect(envJobs.every((j) => j.environmentId === env.id)).toBe(true);
    expect((await inDefault("/api/jobs")).map((j) => j.id)).not.toContain(job.id);
    expect((await inEnv("/api/history")).map((h) => h.id)).toEqual(envJobs.map((j) => j.id).reverse());
    expect((await inDefault("/api/history")).map((h) => h.id)).not.toContain(job.id);
    expect((await inEnv("/api/schedules")).map((s) => s.id)).toEqual([schedule.id]);
    expect((await inDefault("/api/schedules")).map((s) => s.id)).not.toContain(schedule.id);
    expect((await inEnv("/api/chains")).map((c) => c.id)).toEqual([chain.id]);
    expect((await inDefault("/api/chains")).map((c) => c.id)).not.toContain(chain.id);
    expect((await fetch(`${mockUrl}/api/jobs/${job.id}`)).status).toBe(404);
    // Without a login, another organization's environment can't be seen at all.
    expect((await fetch(`${mockUrl}/api/jobs?environmentId=${env.id}`)).status).toBe(404);
  });
});

test("mock datasets require login and are scoped to the selected environment", async () => {
  const path = "/api/datasets";
  expect((await fetch(`${mockUrl}${path}`)).status).toBe(401);
  const login = await fetch(`${mockUrl}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "DATAUSER", password: "mock" }),
  });
  expect(login.status).toBe(200);
  const headers = { cookie: login.headers.get("set-cookie").split(";")[0] };
  expect(await getJson(`${mockUrl}${path}?environmentId=env_default`, { headers }))
    .toEqual([{ name: "DEMO.JCL", type: "PO" }]);
  const members = `${mockUrl}${path}/DEMO.JCL/members`;
  expect(await getJson(`${members}?environmentId=env_default`, { headers })).toEqual([{ name: "HELLO" }]);

  const member = `${mockUrl}${path}/DEMO.JCL/members/HELLO`;
  expect(await getJson(`${member}?environmentId=env_default`, { headers }))
    .toMatchObject({ name: "DEMO.JCL", member: "HELLO", content: expect.stringContaining("IEFBR14") });

  const environment = await getJson(`${mockUrl}/api/orgs/org_default/environments`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ name: "Dataset Test", zosmfBaseUrl: "https://dataset.invalid", username: "Z1", password: "mock" }),
  });
  expect(await getJson(`${mockUrl}${path}?environmentId=${environment.id}`, { headers })).toEqual([]);
  expect((await fetch(`${members}?environmentId=${environment.id}`, { headers })).status).toBe(404);
  expect((await fetch(`${member}?environmentId=${environment.id}`, { headers })).status).toBe(404);
});

// Sends the same request to both servers, logged in, and returns [mock, real] as
// { status, body }. body is sent as is when it's a string, or else as JSON. The
// environment is named because earlier tests give the mock a second one.
async function askBoth(method, path, body) {
  return Promise.all(
    [mockUrl, realUrl].map(async (base) => {
      const res = await fetch(`${base}${path}?environmentId=env_default`, {
        method,
        headers: { cookie: realCookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    })
  );
}

describe("contract parity: the JOB statement check (SPOOL-65)", () => {
  const STEP = "\n//S1 EXEC PGM=IEFBR14";
  const runAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  test.each([
    ["lowercase job", `//lower job (ACCT)${STEP}`],
    ["a lowercase name", `//lower JOB (ACCT)${STEP}`],
    ["a lowercase operation", `//LOWER job (ACCT)${STEP}`],
    ["a 9-character name", `//TOOLONGNM JOB (ACCT)${STEP}`],
    ["a name split from JOB by a line break", `//SPLIT\nJOB (ACCT)${STEP}`],
    ["a name starting with a digit", `//1ABC JOB (ACCT)${STEP}`],
    ["no JOB statement", STEP],
    ["an empty string", ""],
    ["a number", 5],
    ["nothing", undefined],
  ])("%s is refused by jobs, chains and schedules with one message", async (_, jcl) => {
    const error = expect.stringMatching(/^jcl must be a string containing a valid JOB statement, in uppercase/);
    for (const path of ["/api/jobs", "/api/schedules"]) {
      const body = path === "/api/jobs" ? { jcl } : { jcl, runAt };
      const [mock, real] = await askBoth("POST", path, body);
      expect(real, path).toEqual({ status: 400, body: { error } });
      expect(mock, path).toEqual(real);
    }
    const [mock, real] = await askBoth("POST", "/api/chains", { steps: [{ jcl }] });
    expect(real.status).toBe(400);
    expect(real.body.error).toMatch(/^Step 1: jcl must be a string containing a valid JOB statement, in uppercase/);
    expect(mock).toEqual(real);
  });

  test.each([
    ["an 8-character name", `//EIGHTCHR JOB (ACCT)${STEP}`],
    ["national characters", `//@#$A JOB${STEP}`],
    ["Windows line endings", `//CRLF JOB\r\n//S1 EXEC PGM=IEFBR14\r\n`],
    ["a comment before it", `//* FIRST\n//AFTER\tJOB (ACCT)${STEP}`],
  ])("%s is accepted by both", async (_, jcl) => {
    for (const [path, body, status] of [
      ["/api/jobs", { jcl }, 201],
      ["/api/schedules", { jcl, runAt }, 201],
      ["/api/chains", { steps: [jcl] }, 202],
    ]) {
      const [mock, real] = await askBoth("POST", path, body);
      expect([mock.status, real.status], path).toEqual([status, status]);
    }
  });
});

describe("contract parity: bodies that can't be read (SPOOL-66)", () => {
  const tooBig = JSON.stringify({ jcl: "x".repeat(1.1 * 1024 * 1024) });

  test.each([
    ["POST", "/api/jobs"],
    ["POST", "/api/chains"],
    ["POST", "/api/schedules"],
    ["PATCH", "/api/schedules/1"],
    ["POST", "/api/login"],
    ["POST", "/api/keys"],
    ["POST", "/api/notifications"],
    ["PATCH", "/api/users/TESTER"],
    ["POST", "/api/orgs"],
  ])("%s %s says the same for bad JSON and for a body over 1 MiB", async (method, path) => {
    const invalid = { status: 400, body: { error: "Invalid JSON body" } };
    for (const body of ["{bad", '{"jcl": "x"', "nope"]) expect(await askBoth(method, path, body)).toEqual([invalid, invalid]);
    const large = { status: 413, body: { error: "Request body exceeds 1 MiB" } };
    expect(await askBoth(method, path, tooBig)).toEqual([large, large]);
  });

  test("a path that can't be decoded is a 400 on both, not a server error", async () => {
    const [mock, real] = await askBoth("GET", "/api/jobs/%E0%A4%A");
    expect(real.status).toBe(400);
    expect(mock).toEqual(real);
  });
});

test("contract parity: a job ID works in any case on every job route (SPOOL-67)", async () => {
  // Without LLM_API_KEY the real server has no model to ask, hence its 503s.
  const jcl = "//CASEJOB JOB (ACCT)\n//S1 EXEC PGM=IEFBR14";
  const submitted = (await askBoth("POST", "/api/jobs", { jcl })).map((res) => res.body);
  const running = (await askBoth("POST", "/api/jobs", { jcl })).map((res) => res.body);
  expect((await fetch(`${mockUrl}/api/jobs/${submitted[0].id}?environmentId=env_default`, { method: "DELETE" })).status).toBe(204);
  Object.assign(zosmf.jobs.get(submitted[1].jobId), { status: "OUTPUT", retcode: "CC 0000" });

  const cookie = realCookie;
  const ask = async (base, method, path) => {
    const res = await fetch(`${base}/api/jobs/${path}?environmentId=env_default`, { method, headers: { cookie } });
    // An explanation says when it was generated.
    return { status: res.status, body: (await res.text()).replace(/"generatedAt":"[^"]+"/, "") };
  };
  for (const [i, base] of [mockUrl, realUrl].entries()) {
    const id = submitted[i].id;
    const [file] = JSON.parse((await ask(base, "GET", `${id}/files`)).body);
    for (const [method, suffix, status] of [
      ["GET", "", 200],
      ["GET", "/files", 200],
      ["GET", `/files/${file.id}`, 200],
      ["POST", "/explain", i === 0 ? 200 : 503],
      ["POST", "/suggest-fix", i === 0 ? 200 : 503],
      ["DELETE", "", 409],
    ]) {
      const upper = await ask(base, method, id + suffix);
      const label = `${base === mockUrl ? "mock" : "real"} ${method} ${suffix}`;
      expect(upper.status, label).toBe(status);
      expect(await ask(base, method, id.toLowerCase() + suffix), label).toEqual(upper);
    }
    expect((await ask(base, "DELETE", running[i].id.toLowerCase())).status).toBe(204);
  }
});
