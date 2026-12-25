import { once } from "node:events";
import bcrypt from "bcryptjs";
import express from "express";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { insertEnvironment, insertOrganization, saveUser } from "../lib/db.js";
import { encryptCredentials } from "../lib/environments.js";

const zosmf = vi.hoisted(() => ({ list: vi.fn(), text: vi.fn(), jobStatus: vi.fn(), spoolFiles: vi.fn() }));
vi.mock("dotenv/config", () => ({}));
vi.mock("@zowe/core-for-zowe-sdk", async (importOriginal) => {
  const sdk = await importOriginal();
  return {
    ...sdk,
    ZosmfRestClient: { getExpectJSON: zosmf.list, getExpectString: zosmf.text },
  };
});
vi.mock("@zowe/zos-jobs-for-zowe-sdk", async (importOriginal) => {
  const sdk = await importOriginal();
  return {
    ...sdk,
    GetJobs: { getStatus: zosmf.jobStatus, getSpoolFiles: zosmf.spoolFiles },
  };
});

const password = "dataset-test-password";
const cookies = {};
let server;
let base;

async function request(path, user) {
  const response = await fetch(`${base}${path}`, { headers: user ? { cookie: cookies[user] } : {} });
  return [response.status, await response.json()];
}

beforeAll(async () => {
  vi.stubEnv("PORT", "0");
  vi.stubEnv("SPOOLIFY_SECRET_KEY", "cd".repeat(32));
  vi.stubEnv("MAINFRAME_HOST", "");
  await insertOrganization({ id: "org_datasets", name: "Datasets" });
  for (const id of ["env_dataa", "env_datab"]) {
    await insertEnvironment({
      id,
      orgId: "org_datasets",
      name: id,
      zosmfBaseUrl: `https://${id.replace("_", "-")}.invalid`,
      credentials: encryptCredentials(id, { username: id, password: "unused" }),
      status: "healthy",
      checkedAt: new Date().toISOString(),
    });
  }
  const hash = bcrypt.hashSync(password, 4);
  for (const role of ["admin", "operator", "viewer"]) {
    await saveUser(role.toUpperCase(), hash, { orgId: "org_datasets", role });
  }
  await saveUser("OUTSIDE", hash, { role: "operator" });

  const listen = vi.spyOn(express.application, "listen");
  await import("../index.js");
  server = listen.mock.results[0].value;
  listen.mockRestore();
  if (!server.listening) await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;

  for (const user of ["admin", "operator", "viewer", "outside"]) {
    const response = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: user, password }),
    });
    expect(response.status).toBe(200);
    cookies[user] = response.headers.get("set-cookie").split(";")[0];
  }
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  vi.unstubAllEnvs();
});

test("lists datasets using the selected environment's credentials", async () => {
  zosmf.list.mockImplementation(async (session) => ({
    items: session.ISession.user === "env_dataa" ? [{ dsname: "DEMO.JCL", dsorg: "PO" }] : [],
  }));
  expect(await request("/api/datasets?environmentId=env_dataa", "operator"))
    .toEqual([200, [{ name: "DEMO.JCL", type: "PO" }]]);
  expect(await request("/api/datasets?environmentId=env_datab", "admin")).toEqual([200, []]);
  expect(zosmf.list).toHaveBeenLastCalledWith(
    expect.objectContaining({ ISession: expect.objectContaining({ hostname: "env-datab.invalid", user: "env_datab" }) }),
    "/zosmf/restfiles/ds?dslevel=**",
    expect.arrayContaining([{ "X-IBM-Attributes": "base" }]),
  );
});

test("reads member text and maps a missing member to a dataset error", async () => {
  zosmf.text.mockResolvedValueOnce("one\ntwo\n");
  const path = "/api/datasets/demo.jcl/members/hello?environmentId=env_dataa";
  expect(await request(path, "operator")).toEqual([200, { name: "DEMO.JCL", member: "HELLO", content: "one\ntwo\n" }]);
  expect(zosmf.text).toHaveBeenLastCalledWith(
    expect.objectContaining({ ISession: expect.objectContaining({ user: "env_dataa" }) }),
    "/zosmf/restfiles/ds/DEMO.JCL(HELLO)",
    expect.arrayContaining([{ "X-IBM-Data-Type": "text" }]),
  );
  zosmf.text.mockRejectedValueOnce(Object.assign(new Error("missing"), { errorCode: "404" }));
  expect(await request(path, "operator")).toEqual([404, { error: "Dataset member not found" }]);
});

test("lists members of a PDS using the selected environment", async () => {
  zosmf.list.mockResolvedValueOnce({ items: [{ member: "HELLO" }, { member: "WORLD" }] });
  const path = "/api/datasets/demo.jcl/members?environmentId=env_datab";
  expect(await request(path, "operator")).toEqual([200, [{ name: "HELLO" }, { name: "WORLD" }]]);
  expect(zosmf.list).toHaveBeenLastCalledWith(
    expect.objectContaining({ ISession: expect.objectContaining({ user: "env_datab" }) }),
    "/zosmf/restfiles/ds/DEMO.JCL/member",
    expect.arrayContaining([{ "X-IBM-Max-Items": "0" }]),
  );
  zosmf.list.mockRejectedValueOnce(Object.assign(new Error("missing"), { errorCode: "404" }));
  expect(await request(path, "operator")).toEqual([404, { error: "Dataset not found" }]);
});

test("the shared reader preserves the spool content response and z/OSMF path", async () => {
  zosmf.jobStatus.mockResolvedValueOnce({ jobname: "HELLO", jobid: "JOB00001", status: "OUTPUT" });
  zosmf.spoolFiles.mockResolvedValueOnce([
    { jobname: "HELLO", jobid: "JOB00001", id: 1, ddname: "JESMSGLG", stepname: "JES2" },
  ]);
  zosmf.text.mockResolvedValueOnce("job output\n");
  expect(await request("/api/jobs/HELLO-JOB00001/files/1?environmentId=env_dataa", "viewer"))
    .toEqual([200, { id: "1", ddName: "JESMSGLG", stepName: "JES2", procStep: null, content: "job output\n" }]);
  expect(zosmf.text).toHaveBeenLastCalledWith(
    expect.objectContaining({ ISession: expect.objectContaining({ user: "env_dataa" }) }),
    "/zosmf/restjobs/jobs/HELLO/JOB00001/files/1/records",
    [{ "Content-Type": "text/plain; charset=utf8" }],
  );
});

test("rejects unauthorized, ambiguous, and malformed requests before contacting z/OSMF", async () => {
  zosmf.list.mockClear();
  zosmf.text.mockClear();
  for (const path of ["/api/datasets", "/api/datasets/DEMO.JCL/members", "/api/datasets/DEMO.JCL/members/HELLO"]) {
    const scoped = `${path}?environmentId=env_dataa`;
    expect((await request(scoped))[0]).toBe(401);
    expect((await request(scoped, "viewer"))[0]).toBe(403);
    expect((await request(scoped, "outside"))[0]).toBe(404);
    expect((await request(path, "operator"))[0]).toBe(400);
  }
  expect((await request("/api/datasets/DEMO%2FJCL/members/HELLO?environmentId=env_dataa", "operator"))[0]).toBe(400);
  expect(zosmf.list).not.toHaveBeenCalled();
  expect(zosmf.text).not.toHaveBeenCalled();
});
