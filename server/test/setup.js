import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs before each test file is imported, so lib/db.js opens a throwaway SQLite
// file instead of server/spoolify.db. Each test file gets its own.
process.env.SPOOLIFY_DB = join(mkdtempSync(join(tmpdir(), "spoolify-test-")), "test.db");

// The background look at unfinished jobs (lib/job-watcher.js) is off unless a test turns
// it on, so tests that count mainframe calls see only their own.
process.env.JOB_WATCH_MS ??= "0";
