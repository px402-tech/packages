// file: packages/sdk/src/sqlite.ts
// The little of SQLite the journal needs, over the one built into the runtime: bun:sqlite on Bun, node:sqlite on Node.
// Neither is a dependency, so installing the SDK compiles nothing. Integers come back as bigint on both: amounts are
// int64 base units, never a lossy number.
import { createRequire } from "node:module";

export type SqlParam = string | bigint | null;

export interface SqliteStatement<Row> {
  /** null when no row matches. */
  get(...params: SqlParam[]): Row | null;
  all(...params: SqlParam[]): Row[];
  run(...params: SqlParam[]): void;
}

export interface SqliteDatabase {
  query<Row = unknown>(sql: string): SqliteStatement<Row>;
  /** Runs `fn` inside BEGIN IMMEDIATE, which takes the write lock before anything is read. */
  immediate<T>(fn: () => T): T;
  close(): void;
}

/** The statement methods both drivers share. */
interface DriverStatement {
  get(...params: SqlParam[]): unknown;
  all(...params: SqlParam[]): unknown[];
  run(...params: SqlParam[]): unknown;
}

interface Driver {
  prepare(sql: string): DriverStatement;
  exec(sql: string): void;
  close(): void;
}

// Required at call time, not imported: each runtime can load only its own module, and a static import of the other
// would fail before any code ran.
const load = createRequire(import.meta.url);

function openBun(path: string): Driver {
  const { Database } = load("bun:sqlite") as typeof import("bun:sqlite");
  const db = new Database(path, { create: true, safeIntegers: true });
  return {
    prepare: (sql) => db.query(sql) as unknown as DriverStatement,
    exec: (sql) => void db.run(sql),
    close: () => db.close(),
  };
}

function openNode(path: string): Driver {
  const { DatabaseSync } = load("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(path);
  return {
    prepare: (sql) => {
      const statement = db.prepare(sql);
      statement.setReadBigInts(true);
      return statement as unknown as DriverStatement;
    },
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
  };
}

export function openSqlite(path: string): SqliteDatabase {
  const driver = process.versions["bun"] === undefined ? openNode(path) : openBun(path);
  return {
    query<Row>(sql: string): SqliteStatement<Row> {
      const statement = driver.prepare(sql);
      return {
        // node:sqlite answers undefined for no row, bun:sqlite null.
        get: (...params) => (statement.get(...params) ?? null) as Row | null,
        all: (...params) => statement.all(...params) as Row[],
        run: (...params) => void statement.run(...params),
      };
    },
    immediate<T>(fn: () => T): T {
      driver.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        driver.exec("COMMIT");
        return result;
      } catch (cause) {
        driver.exec("ROLLBACK");
        throw cause;
      }
    },
    close: () => driver.close(),
  };
}
