import Sqlite from "better-sqlite3";
import pg from "pg";
import { MIGRATIONS, POSTGRES_MIGRATIONS } from "./migrations.js";

// The one way to run SQL (SPOOL-57, docs/database.md). SQLite and Postgres run the same
// queries, so SQL has to work on both. Every database is opened as the same small object:
//   all(sql, params)  the rows
//   get(sql, params)  the first row, or null
//   run(sql, params)  how many rows it changed
//   transaction(fn)   runs fn(tx) and saves all of it or, if it throws, none of it.
//                     Inside fn use only tx: a query on the database itself waits for
//                     the transaction to end, so fn would wait for itself.
//   close()
// params is an object for @name placeholders, or an array for ? ones.

// Splits SQL into its placeholders and the text Postgres wants, which numbers them.
// names[i] says which value $i+1 is: a name, or a position for ?.
function parse(sql) {
  const names = [];
  const text = sql.replace(/@(\w+)|\?/g, (placeholder, name) => {
    if (name === undefined) names.push(names.length);
    else if (!names.includes(name)) names.push(name);
    return `$${name === undefined ? names.length : names.indexOf(name) + 1}`;
  });
  return { text, names };
}

// Both databases would quietly use null for a value that was forgotten.
function checkParams(names, params) {
  for (const name of names) if (params[name] === undefined) throw new Error(`Missing SQL parameter: ${name}`);
}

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
  function execute(method, sql, params = []) {
    if (!statements.has(sql)) statements.set(sql, { ...parse(sql), statement: sqlite.prepare(sql) });
    const { names, statement } = statements.get(sql);
    checkParams(names, params);
    return names.length > 0 ? statement[method](params) : statement[method]();
  }
  const queries = {
    all: async (sql, params) => execute("all", sql, params),
    get: async (sql, params) => execute("all", sql, params)[0] ?? null,
    run: async (sql, params) => execute("run", sql, params).changes,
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

// Postgres text can't hold a NUL character, and one in a job's JCL must not lose the
// job's history, so it is stored as the "unreadable character" sign.
const storable = (value) => (typeof value === "string" ? value.replaceAll("\0", "\uFFFD") : value);

const BIGINT = 20; // pg returns these as text; IDs and counts here are safely exact numbers
const types = {
  getTypeParser: (oid, format) => (oid === BIGINT ? Number : pg.types.getTypeParser(oid, format)),
};

export async function openPostgres(url) {
  const pool = new pg.Pool({
    connectionString: url,
    types,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true, // so a script ends when it is done
  });
  // Without a listener, losing an idle connection would stop the server. The next query
  // opens a new one.
  pool.on("error", (err) => console.error(`Lost a database connection: ${err.message}`));

  const statements = new Map();
  function queriesOn(client) {
    async function query(sql, params = []) {
      if (!statements.has(sql)) statements.set(sql, parse(sql));
      const { text, names } = statements.get(sql);
      checkParams(names, params);
      return client.query(text, names.map((name) => storable(params[name])));
    }
    return {
      all: async (sql, params) => (await query(sql, params)).rows,
      get: async (sql, params) => (await query(sql, params)).rows[0] ?? null,
      run: async (sql, params) => (await query(sql, params)).rowCount,
    };
  }

  async function withTransaction(fn) {
    const client = await pool.connect();
    let broken;
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      // If even the rollback fails, the connection is dropped, which also undoes it.
      await client.query("ROLLBACK").catch((rollbackErr) => (broken = rollbackErr));
      throw err;
    } finally {
      client.release(broken);
    }
  }

  await withTransaction(async (client) => {
    // One server at a time, in case two start on a new database together.
    await client.query("SELECT pg_advisory_xact_lock(57)");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)");
    const { rows } = await client.query("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations");
    for (const [index, migration] of POSTGRES_MIGRATIONS.entries()) {
      if (index < rows[0].version) continue;
      await client.query(migration);
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [index + 1]);
    }
  });

  return {
    ...queriesOn(pool),
    transaction: (fn) => withTransaction((client) => fn(queriesOn(client))),
    close: () => pool.end(),
  };
}

// True if the error is a row breaking a UNIQUE rule, on either database.
export const isUniqueViolation = (err) => err.code === "SQLITE_CONSTRAINT_UNIQUE" || err.code === "23505";
