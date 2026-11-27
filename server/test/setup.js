import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs before each test file is imported, so lib/db.js opens a throwaway SQLite
// file instead of server/spoolify.db. Each test file gets its own.
process.env.SPOOLIFY_DB = join(mkdtempSync(join(tmpdir(), "spoolify-test-")), "test.db");
