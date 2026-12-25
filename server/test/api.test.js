import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, test } from "vitest";
import { JOB_STATEMENT_ERROR } from "../lib/jcl.js";

const serverDir = fileURLToPath(new URL("../", import.meta.url));
let tempDir;
let database;
let mockProcess;
let mockBaseUrl;
let authServer;
let authBaseUrl;
let authApp;
let createJobStream;

async function getPort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function listen(app) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function readJson(response) {
  return response.json();
}

async function startMockServer() {
  const port = await getPort();
  mockBaseUrl = `http://127.0.0.1:${port}`;
  mockProcess = spawn(process.execPath, ["mock-server.js"], {
    cwd: serverDir,
    env: { ...process.env, MOCK_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Mock server did not start. ${output}`)), 10000);
    mockProcess.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes("Mock server running")) {
        clearTimeout(timeout);
        resolve();
      }
    });
    mockProcess.stderr.on("data", (chunk) => { output += chunk.toString(); });
    mockProcess.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    mockProcess.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Mock server exited with ${code}. ${output}`));
    });
  });
}

beforeAll(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "spoolify-tests-"));
  process.env.SPOOLIFY_DB = path.join(tempDir, "test.db");

  const [{ default: express }, { default: cookieParser }, { default: bcrypt }, auth, dbModule] = await Promise.all([
    import("express"),
    import("cookie-parser"),
    import("bcryptjs"),
    import("../lib/auth.js"),
    import("../lib/db.js"),
  ]);
  ({ createJobStream } = await import("../lib/job-stream.js"));
  database = dbModule.db;
  await dbModule.saveUser("TESTER", bcrypt.hashSync("correct-horse-123", 10));

  // Exercise the production auth handlers and middleware over HTTP without
  // requiring credentials for a live mainframe.
  authApp = express();
  authApp.use(express.json());
  authApp.use(cookieParser());
  authApp.post("/api/login", auth.login);
  authApp.post("/api/logout", auth.logout);
  authApp.get("/api/me", auth.me);
  authApp.post("/api/jobs", auth.requireAuth, (req, res) => res.status(201).json({ owner: req.username }));
  authApp.delete("/api/jobs/:id", auth.requireAuth, (req, res) => res.status(204).end());
  authServer = await listen(authApp);
  authBaseUrl = `http://127.0.0.1:${authServer.address().port}`;

  await startMockServer();
});

afterAll(async () => {
  if (mockProcess && mockProcess.exitCode === null) {
    const exited = once(mockProcess, "exit");
    mockProcess.kill();
    await exited;
  }
  if (authServer?.listening) await new Promise((resolve, reject) => authServer.close((error) => error ? reject(error) : resolve()));
  database?.close();
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

test("submit accepts valid JCL and reports invalid request bodies", async () => {
  const response = await fetch(`${mockBaseUrl}/api/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jcl: "//SUBMIT1 JOB (ACCT)\n//STEP1 EXEC PGM=IEFBR14", owner: "tester" }),
  });
  assert.equal(response.status, 201);
  const job = await readJson(response);
  assert.match(job.id, /^SUBMIT1-JOB\d{5}$/);
  assert.equal(job.name, "SUBMIT1");
  assert.equal(job.owner, "TESTER");
  assert.equal(job.status, "INPUT");
  assert.equal(response.headers.get("location"), `/api/jobs/${job.id}`);

  const missingJcl = await fetch(`${mockBaseUrl}/api/jobs`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jcl: "" }),
  });
  assert.equal(missingJcl.status, 400);
  assert.equal((await readJson(missingJcl)).error, JOB_STATEMENT_ERROR);

  const badJcl = await fetch(`${mockBaseUrl}/api/jobs`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jcl: "//STEP1 EXEC PGM=IEFBR14" }),
  });
  assert.equal(badJcl.status, 400);

  const wrongType = await fetch(`${mockBaseUrl}/api/jobs`, {
    method: "POST", headers: { "content-type": "text/plain" }, body: "//SUBMIT2 JOB",
  });
  assert.equal(wrongType.status, 415);

  const invalidJson = await fetch(`${mockBaseUrl}/api/jobs`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{invalid",
  });
  assert.equal(invalidJson.status, 400);
  assert.equal((await readJson(invalidJson)).error, "Invalid JSON body");

  const oversized = await fetch(`${mockBaseUrl}/api/jobs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jcl: "x".repeat(1024 * 1024) }),
  });
  assert.equal(oversized.status, 413);
  assert.equal((await readJson(oversized)).error, "Request body exceeds 1 MiB");
});

test("job listing combines filters and rejects invalid query parameters", async () => {
  const created = await fetch(`${mockBaseUrl}/api/jobs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jcl: "//FILTERME JOB (ACCT)\n//STEP1 EXEC PGM=IEFBR14", owner: "tester" }),
  });
  const createdJob = await readJson(created);

  const filtered = await fetch(`${mockBaseUrl}/api/jobs?owner=tester&name=filter&status=input`);
  assert.equal(filtered.status, 200);
  assert.deepEqual((await readJson(filtered)).map(({ id }) => id), [createdJob.id]);

  const unknown = await fetch(`${mockBaseUrl}/api/jobs?unexpected=1`);
  assert.equal(unknown.status, 400);
  const invalidStatus = await fetch(`${mockBaseUrl}/api/jobs?status=FAILED`);
  assert.equal(invalidStatus.status, 400);
  const duplicate = await fetch(`${mockBaseUrl}/api/jobs?status=INPUT&status=OUTPUT`);
  assert.equal(duplicate.status, 400);

  const found = await fetch(`${mockBaseUrl}/api/jobs/${createdJob.id}`);
  assert.equal(found.status, 200);
  assert.equal((await readJson(found)).id, createdJob.id);
  const missing = await fetch(`${mockBaseUrl}/api/jobs/DOES-NOT-EXIST`);
  assert.equal(missing.status, 404);
});

test("spool listing and reading return normal output and failed-job diagnostics", async () => {
  const filesResponse = await fetch(`${mockBaseUrl}/api/jobs/HELLOJOB-JOB00001/files`);
  assert.equal(filesResponse.status, 200);
  const files = await readJson(filesResponse);
  assert.equal(files[0].ddName, "JESMSGLG");
  assert.equal("content" in files[0], false);

  const normalFile = await fetch(`${mockBaseUrl}/api/jobs/HELLOJOB-JOB00001/files/1`);
  assert.equal(normalFile.status, 200);
  const normal = await readJson(normalFile);
  assert.equal(normal.stepName, "JES2");
  assert.match(normal.content, /ENDED - CC 0000/);

  const diagnosticFile = await fetch(`${mockBaseUrl}/api/jobs/BADJCL-JOB00003/files/3`);
  assert.equal(diagnosticFile.status, 200);
  const diagnostic = await readJson(diagnosticFile);
  assert.equal(diagnostic.ddName, "JESYSMSG");
  assert.match(diagnostic.content, /IEFC452I JOB NOT RUN - JCL ERROR/);

  const missingFile = await fetch(`${mockBaseUrl}/api/jobs/HELLOJOB-JOB00001/files/unknown`);
  assert.equal(missingFile.status, 404);
  const missingJob = await fetch(`${mockBaseUrl}/api/jobs/MISSING-JOB00000/files`);
  assert.equal(missingJob.status, 404);
});

test("jobs without output expose no files, and cancel handles active and finished jobs", async () => {
  const created = await fetch(`${mockBaseUrl}/api/jobs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jcl: "//CANCELME JOB (ACCT)\n//STEP1 EXEC PGM=IEFBR14" }),
  });
  const job = await readJson(created);

  const earlyFiles = await fetch(`${mockBaseUrl}/api/jobs/${job.id}/files`);
  assert.deepEqual(await readJson(earlyFiles), []);
  const earlyRead = await fetch(`${mockBaseUrl}/api/jobs/${job.id}/files/1`);
  assert.equal(earlyRead.status, 404);

  const canceled = await fetch(`${mockBaseUrl}/api/jobs/${job.id}`, { method: "DELETE" });
  assert.equal(canceled.status, 204);
  const current = await fetch(`${mockBaseUrl}/api/jobs/${job.id}`);
  assert.equal((await readJson(current)).returnCode, "CANCELED");
  const canceledAgain = await fetch(`${mockBaseUrl}/api/jobs/${job.id}`, { method: "DELETE" });
  assert.equal(canceledAgain.status, 409);

  const finished = await fetch(`${mockBaseUrl}/api/jobs/HELLOJOB-JOB00001`, { method: "DELETE" });
  assert.equal(finished.status, 409);
  const missing = await fetch(`${mockBaseUrl}/api/jobs/MISSING-JOB00000`, { method: "DELETE" });
  assert.equal(missing.status, 404);
});

test("SSE stream connects, emits a heartbeat, and closes cleanly", async () => {
  const response = await fetch(`${mockBaseUrl}/api/stream`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  let output = decoder.decode(first.value);
  assert.match(output, /: connected\n\n/);

  while (!output.includes(": heartbeat\n\n")) {
    const next = await reader.read();
    assert.equal(next.done, false);
    output += decoder.decode(next.value);
  }
  await reader.cancel();
}, 25000);

test("real stream reports a rejected mainframe login and stops polling", async () => {
  const { EventEmitter } = await import("node:events");
  let requests = 0;
  let output = "";
  const stream = createJobStream({
    getJobs: async () => {
      requests += 1;
      throw Object.assign(new Error("Unauthorized"), { errorCode: 401 });
    },
    record: () => {},
    pollMs: 1,
    heartbeatMs: 5,
  });
  const request = new EventEmitter();
  const response = {
    set: () => {},
    flushHeaders: () => {},
    write: (chunk) => { output += chunk; },
  };

  stream.handleStream(request, response);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(output, /: connected\n\n/);
  assert.match(output, /: heartbeat\n\n/);
  assert.match(output, /event: stream-stopped\ndata: \{"error":"Mainframe login failed/);
  assert.equal(requests, 1);
  request.emit("close");
});

test("login, logout, session checks, and real-server write authorization", async () => {
  const anonymous = await fetch(`${authBaseUrl}/api/me`);
  assert.equal(anonymous.status, 401);
  assert.equal((await readJson(anonymous)).error, "Not logged in");

  const badPassword = await fetch(`${authBaseUrl}/api/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "tester", password: "wrong-password" }),
  });
  const badUsername = await fetch(`${authBaseUrl}/api/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "unknown", password: "wrong-password" }),
  });
  assert.equal(badPassword.status, 401);
  assert.deepEqual(await readJson(badPassword), await readJson(badUsername));

  const loginResponse = await fetch(`${authBaseUrl}/api/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "tester", password: "correct-horse-123" }),
  });
  assert.equal(loginResponse.status, 200);
  assert.match(loginResponse.headers.get("set-cookie"), /spoolify_session=.*HttpOnly/i);
  const { username } = await readJson(loginResponse);
  assert.equal(username, "TESTER");
  const cookie = loginResponse.headers.get("set-cookie").split(";")[0];

  const me = await fetch(`${authBaseUrl}/api/me`, { headers: { cookie } });
  assert.deepEqual(await readJson(me), { username: "TESTER", orgId: "org_default", role: "operator" });
  const allowedSubmit = await fetch(`${authBaseUrl}/api/jobs`, { method: "POST", headers: { cookie } });
  assert.equal(allowedSubmit.status, 201);
  assert.deepEqual(await readJson(allowedSubmit), { owner: "TESTER" });
  const allowedCancel = await fetch(`${authBaseUrl}/api/jobs/JOB00001`, { method: "DELETE", headers: { cookie } });
  assert.equal(allowedCancel.status, 204);

  const noSessionSubmit = await fetch(`${authBaseUrl}/api/jobs`, { method: "POST" });
  assert.equal(noSessionSubmit.status, 401);
  const noSessionCancel = await fetch(`${authBaseUrl}/api/jobs/JOB00001`, { method: "DELETE" });
  assert.equal(noSessionCancel.status, 401);

  const logoutWithoutSession = await fetch(`${authBaseUrl}/api/logout`, { method: "POST" });
  assert.equal(logoutWithoutSession.status, 204);
  const logout = await fetch(`${authBaseUrl}/api/logout`, { method: "POST", headers: { cookie } });
  assert.equal(logout.status, 204);
  const expiredMe = await fetch(`${authBaseUrl}/api/me`, { headers: { cookie } });
  assert.equal(expiredMe.status, 401);
});
