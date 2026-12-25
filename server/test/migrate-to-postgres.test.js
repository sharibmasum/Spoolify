import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Sqlite from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { openPostgres } from "../lib/database.js";
import { db } from "../lib/db.js";
import { MIGRATIONS } from "../lib/migrations.js";

// scripts/migrate-to-postgres.js, run as a person runs it (SPOOL-57). Needs Postgres, so
// it only runs with TEST_DATABASE_URL set (docs/testing.md).

const JCL = "//A JOB (ACCT)\n//* caf\u00e9 'quotes' @name ? $1\n";

// An install from before organizations existed (SQLite migration 5), so the script also
// has to bring it up to date. Schedule 9 was deleted, and must not be numbered again.
function oldInstall({ history = 450 } = {}) {
  const path = join(mkdtempSync(join(tmpdir(), "spoolify-old-")), "old.db");
  const old = new Sqlite(path);
  old.pragma("journal_mode = WAL");
  for (const sql of MIGRATIONS.slice(0, 5)) old.exec(sql);
  old.pragma("user_version = 5");
  old.exec("INSERT INTO users (id, username, password_hash, created_at) VALUES (4, 'MELINA', 'hash', '2026-11-01')");
  const schedule = old.prepare("INSERT INTO schedules (id, source, owner, name, jcl, cron_expression, created_at) VALUES (?, 'mainframe', 'MELINA', 'N', ?, '0 2 * * *', '2026-11-01')");
  schedule.run(3, JCL);
  schedule.run(9, JCL);
  old.exec("DELETE FROM schedules WHERE id = 9");
  for (const id of ["z-first", "a-second"]) {
    old.prepare("INSERT INTO chains (id, source, status, created_at) VALUES (?, 'mainframe', 'succeeded', '2026-11-02')").run(id);
  }
  old.prepare("INSERT INTO chain_steps (chain_id, step, name, jcl, state) VALUES ('z-first', 0, 'A', ?, 'succeeded')").run(JCL);
  const job = old.prepare(
    `INSERT INTO job_history (id, api_id, job_id, name, owner, status, return_code, jcl, source, submitted_at, schedule_id, chain_id, chain_step)
     VALUES (?, ?, ?, 'A', 'MELINA', 'OUTPUT', ?, ?, 'mainframe', '2026-11-02', ?, ?, ?)`
  );
  for (let i = 1; i <= history; i += 1) {
    job.run(i * 2, `A-JOB${i}`, `JOB${i}`, i % 2 ? "CC 0000" : null, JCL, i === 1 ? 3 : null, i === 2 ? "z-first" : null, i === 2 ? 0 : null);
  }
  return { path, old };
}

function migrate(path, env = {}) {
  const child = spawn(process.execPath, ["scripts/migrate-to-postgres.js", path], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, ...env },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, output })));
}

describe.runIf(process.env.DATABASE_URL)("npm run migrate:postgres", () => {
  let url;
  let target;

  beforeEach(async () => {
    const name = `migrate_${Math.random().toString(36).slice(2)}`;
    await db.run(`CREATE DATABASE ${name}`);
    url = new URL(process.env.DATABASE_URL);
    url.pathname = `/${name}`;
    return async () => {
      await target?.close();
      target = undefined;
    };
  });

  it("copies every row of an old install, reports the counts, and leaves the file alone", async () => {
    // Left open, so the newest rows are still only in the -wal file.
    const { path, old } = oldInstall();
    const checksums = () => [path, `${path}-wal`].map((file) => createHash("sha256").update(readFileSync(file)).digest("hex"));
    const before = checksums();
    const TMPDIR = mkdtempSync(join(tmpdir(), "spoolify-tmp-"));
    const { code, output } = await migrate(path, { DATABASE_URL: url.href, TMPDIR });
    expect(output).toMatch(/^job_history +450 +450$/m);
    expect(output).toMatch(/^chains +2 +2$/m);
    expect(code).toBe(0);
    expect(checksums()).toEqual(before);
    expect(readdirSync(TMPDIR)).toEqual([]); // its working copy has password hashes in it

    target = await openPostgres(url.href);
    const [first, second] = await target.all("SELECT * FROM job_history ORDER BY id LIMIT 2");
    expect(first).toMatchObject({
      id: 2, api_id: "A-JOB1", jcl: JCL, return_code: "CC 0000", schedule_id: 3, org_id: "org_default", environment_id: "env_default",
    });
    expect(second).toMatchObject({ id: 4, return_code: null, chain_id: "z-first", chain_step: 0 });
    // Same created_at, so only rowid keeps the order.
    expect((await target.all("SELECT id FROM chains ORDER BY rowid")).map((row) => row.id)).toEqual(["z-first", "a-second"]);
    expect(await target.all("SELECT username, role FROM org_members")).toEqual([{ username: "MELINA", role: "operator" }]);
    old.close();
  });

  it("goes on numbering after the highest ID ever used", async () => {
    const { path, old } = oldInstall({ history: 1 });
    old.close();
    expect((await migrate(path, { DATABASE_URL: url.href })).code).toBe(0);
    target = await openPostgres(url.href);
    const { id } = await target.get(
      "INSERT INTO schedules (source, name, jcl, run_at, created_at) VALUES ('mainframe', 'N', 'x', 'x', 'x') RETURNING id"
    );
    expect(id).toBe(10);
    await target.run("INSERT INTO chains (id, source, status, created_at) VALUES ('third', 'mainframe', 'running', 'x')");
    expect((await target.get("SELECT rowid FROM chains WHERE id = 'third'")).rowid).toBe(3);
  });

  it("refuses a database that already has data, and changes nothing in it", async () => {
    target = await openPostgres(url.href);
    await target.run("INSERT INTO users (username, password_hash, created_at) VALUES ('THERE', 'x', 'x')");
    const { path, old } = oldInstall({ history: 1 });
    old.close();
    const { code, output } = await migrate(path, { DATABASE_URL: url.href });
    expect(code).toBe(1);
    expect(output).toMatch(/Not migrated: .*already has data \(users: 1 rows\)/);
    expect(await target.all("SELECT username FROM users")).toEqual([{ username: "THERE" }]);
    expect(await target.all("SELECT id FROM chains")).toEqual([]);
  });

  it("saves nothing if a row can't be copied", async () => {
    const { path, old } = oldInstall({ history: 1 });
    old.pragma("foreign_keys = OFF");
    old.exec("UPDATE job_history SET schedule_id = 77");
    old.close();
    const { code, output } = await migrate(path, { DATABASE_URL: url.href });
    expect(code).toBe(1);
    expect(output).toMatch(/Not migrated: .*foreign key/);
    target = await openPostgres(url.href);
    for (const table of ["users", "schedules", "job_history"]) expect(await target.all(`SELECT * FROM ${table}`)).toEqual([]);
    expect(await target.all("SELECT id FROM organizations")).toEqual([{ id: "org_default" }]);
  });

  it("explains a missing file or setting", async () => {
    expect((await migrate("/nowhere/x.db", { DATABASE_URL: url.href })).output).toMatch(/No SQLite file at/);
    expect((await migrate("/nowhere/x.db", { DATABASE_URL: "" })).output).toMatch(/Set DATABASE_URL/);
  });
});
