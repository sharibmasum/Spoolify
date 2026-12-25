import { afterEach, describe, expect, it, vi } from "vitest";
import { isUniqueViolation, openSqlite } from "../lib/database.js";
import * as data from "../lib/db.js";

// The query layer itself (SPOOL-57, docs/database.md): what holds on SQLite and on
// Postgres, and that no query reaches another organization's rows.

const { db } = data;
const onPostgres = Boolean(process.env.DATABASE_URL);

const A = { orgId: "org_a", environmentId: "env_a" };
const B = { orgId: "org_b", environmentId: "env_b" };
const JCL = "//ROW JOB (ACCT)";
let sourceCounter = 0;
const newSource = () => `database-${(sourceCounter += 1)}`;
const jobIn = ({ environmentId }, overrides) => ({
  id: "ROW-JOB1", jobId: "JOB1", name: "ROW", owner: "ME", status: "INPUT", returnCode: null, environmentId, ...overrides,
});

afterEach(() => vi.restoreAllMocks());

// One history row, one schedule and one chain in the given scope.
async function addRows(source, scope) {
  const schedule = await data.insertSchedule({ name: "ROW", jcl: JCL, cron: "0 0 * * *", ...scope }, source);
  const chainId = `${source}-${scope.orgId}`;
  await data.insertChain({ id: chainId, steps: [{ name: "ROW", jcl: JCL }], ...scope }, source);
  await data.recordSubmitted(jobIn(scope), JCL, source, { ...scope, scheduleId: schedule.id, chainId, chainStep: 0 });
  const [{ historyId }] = await data.listHistory({}, source, scope);
  return { historyId, scheduleId: schedule.id, chainId };
}

// Everything that reads or changes one organization's jobs, schedules or chains.
const scopedCalls = (source, { historyId, scheduleId, chainId }) => ({
  listHistory: (scope) => data.listHistory({}, source, scope),
  getHistory: (scope) => data.getHistory(historyId, source, scope),
  deleteHistory: (scope) => data.deleteHistory(historyId, source, scope),
  getSubmittedJcl: (scope) => data.getSubmittedJcl("ROW-JOB1", source, scope),
  listHistoryForSchedule: (scope) => data.listHistoryForSchedule(scheduleId, source, scope),
  listHistoryForChain: (scope) => data.listHistoryForChain(chainId, source, scope),
  getSchedule: (scope) => data.getSchedule(scheduleId, source, scope),
  listSchedules: (scope) => data.listSchedules(source, scope),
  updateSchedule: (scope) => data.updateSchedule(scheduleId, { enabled: 0 }, scope),
  deleteSchedule: (scope) => data.deleteSchedule(scheduleId, source, scope),
  getChain: (scope) => data.getChain(chainId, source, scope),
  listChains: (scope) => data.listChains(source, scope),
  updateChainStep: (scope) => data.updateChainStep(chainId, 0, { state: "failed" }, scope),
  finishChain: (scope) => data.finishChain(chainId, "failed", "x", scope),
});

describe("organization isolation in the query layer (FR-28)", () => {
  it.each([
    ["another organization", B],
    ["the right environment but another organization", { ...A, orgId: B.orgId }],
    ["the right organization but another environment", { ...A, environmentId: B.environmentId }],
  ])("gives nothing to, and changes nothing for, %s", async (_, scope) => {
    const source = newSource();
    const rows = await addRows(source, A);
    const calls = scopedCalls(source, rows);
    const snapshot = async () => [
      await data.getHistory(rows.historyId, source, A),
      await data.getSchedule(rows.scheduleId, source, A),
      await data.getChain(rows.chainId, source, A),
    ];
    const before = await snapshot();
    expect(before.every(Boolean)).toBe(true);

    for (const [name, call] of Object.entries(calls)) {
      const result = await call(scope);
      expect(!result || (Array.isArray(result) && result.length === 0), name).toBe(true);
    }
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ["no scope", undefined],
    ["no organization", { environmentId: A.environmentId }],
    ["no environment", { orgId: A.orgId }],
  ])("refuses to run with %s", async (_, scope) => {
    const source = newSource();
    const rows = await addRows(source, A);
    for (const [name, call] of Object.entries(scopedCalls(source, rows))) {
      await expect(call(scope), name).rejects.toThrow(/needs the organization and environment/);
    }
    await expect(data.insertSchedule({ name: "X", jcl: JCL, cron: "0 0 * * *", ...scope }, source)).rejects.toThrow(/needs the org/);
    await expect(data.insertChain({ id: "x", steps: [], ...scope }, source)).rejects.toThrow(/needs the org/);
    // Recording a job never fails the request it belongs to, so this is logged instead.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await data.recordSubmitted(jobIn(A), JCL, source, scope);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/insert failed: This query needs the organization/));
    expect(await data.listHistory({}, source, A)).toHaveLength(1);
  });
});

describe("updates that overlap", () => {
  it("reports a job once when several looks see it finish together", async () => {
    const source = newSource();
    await data.recordSubmitted(jobIn(A), JCL, source, A);
    const finished = [];
    const stop = data.onJobFinished((entry) => finished.push(entry));
    const done = jobIn(A, { status: "OUTPUT", returnCode: "CC 0000" });
    await Promise.all(Array.from({ length: 8 }, () => data.recordStatus(done, source)));
    stop();
    expect(finished).toEqual([{ job: done, orgId: "org_a", owner: "ME" }]);
  });

  it("never reopens a finished job for a status that arrives late", async () => {
    const source = newSource();
    for (let round = 0; round < 10; round += 1) {
      const job = { id: `R${round}-JOB1`, name: `R${round}` };
      await data.recordSubmitted(jobIn(A, job), JCL, source, A);
      await Promise.all([
        data.recordStatus(jobIn(A, { ...job, status: "OUTPUT", returnCode: "CC 0000" }), source),
        data.recordStatus(jobIn(A, { ...job, status: "ACTIVE" }), source),
      ]);
    }
    const rows = await data.listHistory({}, source, A);
    expect(rows.map((row) => row.status)).toEqual(Array(10).fill("OUTPUT"));
    expect(rows.every((row) => row.finishedAt)).toBe(true);
  });

  it("keeps one admin when two admins are demoted at the same moment", async () => {
    await data.insertOrganization({ id: "org_race", name: "Race" });
    for (let round = 0; round < 10; round += 1) {
      for (const name of ["RACE1", "RACE2"]) await data.saveUser(name, "hash", { orgId: "org_race", role: "admin" });
      const results = await Promise.all(["RACE1", "RACE2"].map((name) => data.setMemberRole("org_race", name, "viewer")));
      expect(results.sort()).toEqual(["last_admin", "ok"]);
    }
  });
});

describe("the database interface", () => {
  const names = async () => (await db.all("SELECT name FROM organizations WHERE id LIKE 'org_tx%' ORDER BY id")).map((r) => r.name);
  const insert = (on, id) => on.run("INSERT INTO organizations (id, name, created_at) VALUES (@id, @id, 'now')", { id });

  it("saves all of a transaction or none of it, and keeps working after a failure", async () => {
    await expect(
      db.transaction(async (tx) => {
        await insert(tx, "org_tx1");
        throw new Error("stop");
      })
    ).rejects.toThrow("stop");
    expect(await names()).toEqual([]);
    expect(await db.transaction(async (tx) => (await insert(tx, "org_tx2")) + (await insert(tx, "org_tx3")))).toBe(2);
    expect(await names()).toEqual(["org_tx2", "org_tx3"]);
  });

  it("keeps a query made meanwhile out of a transaction that fails", async () => {
    const failing = db.transaction(async (tx) => {
      await insert(tx, "org_tx4");
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new Error("stop");
    });
    await Promise.all([expect(failing).rejects.toThrow("stop"), insert(db, "org_tx5")]);
    expect(await names()).toEqual(["org_tx2", "org_tx3", "org_tx5"]);
  });

  it("recognizes a duplicate, and fails on a missing parameter", async () => {
    const addUser = () => db.run("INSERT INTO users (username, password_hash, created_at) VALUES ('DUP', 'x', 'x')");
    await addUser();
    expect(isUniqueViolation(await addUser().catch((err) => err))).toBe(true);
    await expect(db.all("SELECT * FROM organizations WHERE id = @id", {})).rejects.toThrow();
    await expect(data.listApiKeys(undefined)).rejects.toThrow();
  });

  it("answers for an ID far past any real one, and filters names literally", async () => {
    const source = newSource();
    expect(await data.getHistory(999999999999999, source, A)).toBeNull();
    await data.recordSubmitted(jobIn(A, { name: "MY_JOB" }), JCL, source, A);
    const matches = async (name) => (await data.listHistory({ name }, source, A)).length;
    expect([await matches("Y_J"), await matches(""), await matches("%"), await matches("MYXJOB"), await matches("\0")]).toEqual([1, 1, 0, 0, 0]);
  });

  it("keeps the history of a job whose JCL has a NUL character", async () => {
    const source = newSource();
    await data.recordSubmitted(jobIn(A), "//A JOB\0", source, A);
    expect(await data.getSubmittedJcl("ROW-JOB1", source, A)).toBe(onPostgres ? "//A JOB\uFFFD" : "//A JOB\0");
  });
});

// Runs with TEST_DATABASE_URL set (docs/testing.md).
describe.runIf(onPostgres)("the Postgres tables", () => {
  it("have the same columns, rules and indexes as the SQLite ones", async () => {
    const reference = openSqlite(":memory:");
    const sqliteColumns = await reference.all(
      `SELECT m.name AS "table", c.name AS "column", CASE WHEN c."notnull" = 1 OR c.pk > 0 THEN 1 ELSE 0 END AS required
       FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'`
    );
    const postgresColumns = await db.all(
      `SELECT table_name AS "table", column_name AS "column", CASE WHEN is_nullable = 'NO' THEN 1 ELSE 0 END AS required
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name <> 'schema_migrations' AND column_name <> 'rowid'`
    );
    const sorted = (rows) => rows.map((row) => `${row.table}.${row.column} ${row.required}`).sort();
    expect(sorted(postgresColumns)).toEqual(sorted(sqliteColumns));

    const sqliteIndexes = await reference.all("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL");
    const postgresIndexes = await db.all("SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' AND indexname NOT LIKE '%_pkey' AND indexname NOT LIKE '%_key'");
    const sortedNames = (rows) => rows.map((row) => row.name).sort();
    expect(sortedNames(postgresIndexes)).toEqual(sortedNames(sqliteIndexes));
    await reference.close();
  });
});
