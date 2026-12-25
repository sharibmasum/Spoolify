import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

// Runs before each test file is imported, so lib/db.js opens a throwaway SQLite
// file instead of server/spoolify.db. Each test file gets its own.
delete process.env.DATABASE_URL;
process.env.SPOOLIFY_DB = join(mkdtempSync(join(tmpdir(), "spoolify-test-")), "test.db");

// With TEST_DATABASE_URL set to a throwaway Postgres server, the same tests run there
// instead (docs/testing.md). Each file gets its own new database on it.
if (process.env.TEST_DATABASE_URL) {
  const url = new URL(process.env.TEST_DATABASE_URL);
  const name = `spoolify_test_${randomBytes(6).toString("hex")}`;
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  await client.query(`CREATE DATABASE ${name}`);
  await client.end();
  url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.href;
}

// The background look at unfinished jobs (lib/job-watcher.js) is off unless a test turns
// it on, so tests that count mainframe calls see only their own.
process.env.JOB_WATCH_MS ??= "0";
