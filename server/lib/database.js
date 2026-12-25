import Sqlite from "better-sqlite3";
import { MIGRATIONS } from "./migrations.js";

// The one way to run SQL. Every database is opened as the same small object:
//   all(sql, params)  the rows
//   get(sql, params)  the first row, or null
//   run(sql, params)  how many rows it changed
//   transaction(fn)   runs fn(tx) and saves all of it or, if it throws, none of it.
//                     Inside fn use only tx: a query on the database itself waits for
//                     the transaction to end, so fn would wait for itself.
//   close()
// params is an object for @name placeholders, or an array for ? ones.

const values = (params) => (params === undefined ? [] : [params]);

export function openSqlite(path) {
  const sqlite = new Sqlite(path);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.transaction(() => {
    const version = sqlite.pragma("user_version", { simple: true });
    for (const migration of MIGRATIONS.slice(version)) sqlite.exec(migration);
    if (version < MIGRATIONS.length) sqlite.pragma(`user_version = ${MIGRATIONS.length}`);
  })();

  const statements = new Map();
  function prepare(sql) {
    if (!statements.has(sql)) statements.set(sql, sqlite.prepare(sql));
    return statements.get(sql);
  }
  const queries = {
    all: async (sql, params) => prepare(sql).all(...values(params)),
    get: async (sql, params) => prepare(sql).all(...values(params))[0] ?? null,
    run: async (sql, params) => prepare(sql).run(...values(params)).changes,
  };

  // There is one connection, so while a transaction is open everything else waits.
  let open = null;
  const whenFree = (query) => async (sql, params) => {
    while (open) await open;
    return query(sql, params);
  };

  return {
    all: whenFree(queries.all),
    get: whenFree(queries.get),
    run: whenFree(queries.run),
    async transaction(fn) {
      while (open) await open;
      let done;
      open = new Promise((resolve) => (done = resolve));
      try {
        sqlite.exec("BEGIN IMMEDIATE");
        try {
          const result = await fn(queries);
          sqlite.exec("COMMIT");
          return result;
        } catch (err) {
          if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
          throw err;
        }
      } finally {
        open = null;
        done();
      }
    },
    close: async () => void sqlite.close(),
  };
}

// True if the error is a row breaking a UNIQUE rule.
export const isUniqueViolation = (err) => err.code === "SQLITE_CONSTRAINT_UNIQUE";
