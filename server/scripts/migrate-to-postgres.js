import "dotenv/config"; // for DATABASE_URL
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Sqlite from "better-sqlite3";
import { openPostgres, openSqlite } from "../lib/database.js";
import { DEFAULT_ORG_ID } from "../lib/migrations.js";

// Moves an install from its SQLite file to a new Postgres database (SPOOL-57,
// docs/database.md). Stop the server first: jobs it records after the copy starts are
// not copied.
//
// Usage: DATABASE_URL=postgres://... npm run migrate:postgres [-- <path to spoolify.db>]
//
// The SQLite file is only read. Everything is copied in one transaction and read back
// for comparison, so Postgres ends up with all of it or, on any problem, none of it.

// Every table, with the ones a table refers to before it.
const TABLES = [
  "organizations", "environments", "users", "org_members", "schedules", "chains", "chain_steps", "job_history",
  "notification_targets", "api_keys",
];
// Tables whose order of adding matters and that have no numeric id to show it.
const WITH_ROWID = new Set(["chains", "notification_targets", "api_keys"]);
const NUMBERED = { users: "id", schedules: "id", job_history: "id", chains: "rowid", notification_targets: "rowid", api_keys: "rowid" };
const BATCH = 200;

const fail = (message) => {
  throw new Error(message);
};

const count = async (db, table) => (await db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n;

// Rows as sorted text, to compare two databases. Postgres can't hold a NUL character, so
// database.js stores one as \uFFFD.
const comparable = (rows, columns) =>
  rows.map((row) => JSON.stringify(columns.map((column) => row[column])).replaceAll("\\u0000", "\uFFFD")).sort();

async function copyTable(source, tx, table) {
  const rows = await source.all(`SELECT ${WITH_ROWID.has(table) ? "rowid, " : ""}* FROM ${table}`);
  if (rows.length === 0) return;
  const columns = Object.keys(rows[0]);
  for (let start = 0; start < rows.length; start += BATCH) {
    const batch = rows.slice(start, start + BATCH);
    const row = `(${columns.map(() => "?").join(", ")})`;
    await tx.run(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${batch.map(() => row).join(", ")}`,
      batch.flatMap((values) => columns.map((column) => values[column]))
    );
  }
  const copied = await tx.all(`SELECT ${columns.join(", ")} FROM ${table}`);
  const [expected, actual] = [comparable(rows, columns), comparable(copied, columns)];
  if (expected.length !== actual.length || expected.some((row, i) => row !== actual[i])) {
    fail(`${table} did not copy exactly. Nothing was saved in Postgres.`);
  }
}

// New rows go on counting from the highest number SQLite ever gave out, so the ID of a
// deleted row is not used again.
async function continueNumbering(source, tx, table) {
  const column = NUMBERED[table];
  const { highest } = await source.get(`SELECT MAX(${column}) AS highest FROM ${table}`);
  const used = await source.get("SELECT seq FROM sqlite_sequence WHERE name = ?", [table]);
  const last = Math.max(highest ?? 0, used?.seq ?? 0);
  if (last > 0) await tx.get(`SELECT setval(pg_get_serial_sequence('${table}', '${column}'), ?)`, [last]);
}

async function migrate(path, url) {
  // Works on a copy, which openSqlite can bring up to the latest tables. backup() also
  // includes what is still in the file's -wal.
  const folder = mkdtempSync(join(tmpdir(), "spoolify-to-postgres-"));
  let source;
  let target;
  try {
    const original = new Sqlite(path, { fileMustExist: true, readonly: true });
    await original.backup(join(folder, "copy.db"));
    original.close();
    source = openSqlite(join(folder, "copy.db"));
    target = await openPostgres(url);

    await target.transaction(async (tx) => {
      for (const table of TABLES) {
        const existing = await count(tx, table);
        const untouched = existing === 0 || (table === "organizations" && existing === 1);
        if (!untouched) fail(`The Postgres database already has data (${table}: ${existing} rows). Use a new, empty one.`);
      }
      // Added by the first Postgres migration; the copied one replaces it.
      await tx.run("DELETE FROM organizations WHERE id = ?", [DEFAULT_ORG_ID]);
      for (const table of TABLES) await copyTable(source, tx, table);
      for (const table of Object.keys(NUMBERED)) await continueNumbering(source, tx, table);
    });

    const line = (...cells) => console.log(cells[0].padEnd(22) + cells.slice(1).map((cell) => String(cell).padStart(10)).join(""));
    line("Table", "SQLite", "Postgres");
    for (const table of TABLES) line(table, await count(source, table), await count(target, table));
  } finally {
    await source?.close();
    await target?.close();
    rmSync(folder, { recursive: true, force: true }); // it has password hashes in it
  }
}

const path = process.argv[2] ?? (process.env.SPOOLIFY_DB || fileURLToPath(new URL("../spoolify.db", import.meta.url)));
try {
  if (!process.env.DATABASE_URL) fail("Set DATABASE_URL to the new Postgres database, in server/.env or the environment.");
  if (!existsSync(path)) fail(`No SQLite file at ${path}.`);
  await migrate(path, process.env.DATABASE_URL);
  console.log("Every row was copied and compared. Keep the SQLite file as a backup.");
} catch (err) {
  console.error(`Not migrated: ${err.message}`);
  process.exitCode = 1;
}
