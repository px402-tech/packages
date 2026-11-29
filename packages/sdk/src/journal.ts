// file: packages/sdk/src/journal.ts
// The local payment journal: bun:sqlite, UNIQUE(nonce), caps checked and reserved in one transaction.
// BEGIN IMMEDIATE takes SQLite's write lock before the spend is read, so concurrent processes on the same file
// serialize on it (the "file lock"): two processes cannot both see room under a cap and both reserve.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { TxSignature } from "@px402-tech/types";
import { evaluateCaps, type CapsPolicy } from "./caps";
import type { HistoryFilter, LocalPayment, LocalPaymentStatus } from "./wallet";

export interface PaymentJournal {
  reserve(input: {
    nonce: string;
    origin: string;
    routeId: string;
    amountBase: bigint;
    traceId: string;
  }): Promise<"reserved" | "cap_exceeded" | "duplicate">;
  /**
   * A reservation that never reached signing, now offered under different terms (amount, route or origin): re-checks the
   * caps for the new terms without counting the old ones, then rewrites the row. A row that is not an unsigned
   * reservation is left alone ("not_replaceable"); when the caps refuse it is released, since it can never be paid.
   */
  rereserve(input: {
    nonce: string;
    origin: string;
    routeId: string;
    amountBase: bigint;
    traceId: string;
  }): Promise<"reserved" | "cap_exceeded" | "not_replaceable">;
  /**
   * The gate before broadcast: it runs after signing and before the send, and a throw stops the send. `senderProof` is
   * the claim signature, already made by then; a server-side journal (custody) stores it, the local one has no use for it.
   */
  markSubmitted(nonce: string, signature: string, senderProof?: string): Promise<void>;
  markClaimed(nonce: string, status: "served" | "rejected", code?: string): Promise<void>;
  release(nonce: string, reason: string): Promise<void>; // only before signing
  spentSince(t: Date): Promise<bigint>;
}

/** The journal plus the reads the scheme and the CLI need. */
export interface JournalHandle extends PaymentJournal {
  get(nonce: string): LocalPayment | undefined;
  history(filter?: HistoryFilter): readonly LocalPayment[];
  close(): void;
}

export interface OpenJournalOptions {
  /** A file path, or ":memory:". */
  readonly path: string;
  readonly caps: CapsPolicy;
  readonly now?: () => Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Money that has left, or may have left: everything except a reservation released before signing. */
const COUNTED = "status IN ('reserved','submitted','served','rejected')";

interface Row {
  nonce: string;
  origin: string;
  route_id: string;
  amount_base: bigint;
  trace_id: string;
  status: LocalPaymentStatus;
  signature: string | null;
  code: string | null;
  created_at: bigint;
}

const toPayment = (r: Row): LocalPayment => ({
  nonce: r.nonce,
  origin: r.origin,
  routeId: r.route_id,
  amountBase: r.amount_base,
  traceId: r.trace_id,
  status: r.status,
  signature: r.signature === null ? null : (r.signature as TxSignature),
  code: r.code,
  createdAt: new Date(Number(r.created_at)),
});

export function openJournal(opts: OpenJournalOptions): JournalHandle {
  const now = opts.now ?? (() => new Date());
  if (opts.path !== ":memory:") mkdirSync(dirname(opts.path), { recursive: true, mode: 0o700 });
  // safeIntegers: amounts are int64 base units and come back as bigint, never a lossy number.
  const db = new Database(opts.path, { create: true, safeIntegers: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = FULL");
  db.run("PRAGMA busy_timeout = 10000");
  db.run(`CREATE TABLE IF NOT EXISTS payments (
    nonce TEXT NOT NULL UNIQUE,
    origin TEXT NOT NULL,
    route_id TEXT NOT NULL,
    amount_base INTEGER NOT NULL CHECK (amount_base > 0),
    trace_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('reserved','submitted','served','rejected','released')),
    signature TEXT,
    code TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.run("CREATE INDEX IF NOT EXISTS payments_created_at_idx ON payments (created_at)");

  const sum = (sql: string, ...params: (string | bigint)[]): bigint => {
    const row = db.query<{ total: bigint | null }, (string | bigint)[]>(sql).get(...params);
    return row?.total ?? 0n;
  };

  /** Spend totals for a cap check; `except` leaves one reservation out (the one being re-evaluated). */
  const spend = (origin: string, since: bigint, except?: string) => {
    const skip = except === undefined ? "" : " AND nonce <> ?";
    const extra = except === undefined ? [] : [except];
    return {
      spentDayBase: sum(`SELECT SUM(amount_base) AS total FROM payments WHERE ${COUNTED} AND created_at >= ?${skip}`, since, ...extra),
      spentTotalBase: sum(`SELECT SUM(amount_base) AS total FROM payments WHERE ${COUNTED}${skip}`, ...extra),
      spentOriginDayBase: sum(
        `SELECT SUM(amount_base) AS total FROM payments WHERE ${COUNTED} AND origin = ? AND created_at >= ?${skip}`,
        origin,
        since,
        ...extra,
      ),
    };
  };

  const rereserveTx = db.transaction((input: { nonce: string; origin: string; routeId: string; amountBase: bigint; traceId: string }) => {
    const row = db.query<Row, [string]>("SELECT * FROM payments WHERE nonce = ?").get(input.nonce);
    if (row === null || row.status !== "reserved" || row.signature !== null) return "not_replaceable" as const;
    const t = BigInt(now().getTime());
    const verdict = evaluateCaps(opts.caps, {
      amountBase: input.amountBase,
      origin: input.origin,
      ...spend(input.origin, t - BigInt(DAY_MS), input.nonce),
    });
    if (!verdict.ok) {
      db.query("UPDATE payments SET status = 'released', code = 'terms_changed', updated_at = ? WHERE nonce = ?").run(t, input.nonce);
      return "cap_exceeded" as const;
    }
    db.query(
      "UPDATE payments SET origin = ?, route_id = ?, amount_base = ?, trace_id = ?, created_at = ?, updated_at = ? WHERE nonce = ?",
    ).run(input.origin, input.routeId, input.amountBase, input.traceId, t, t, input.nonce);
    return "reserved" as const;
  });

  const reserveTx = db.transaction((input: { nonce: string; origin: string; routeId: string; amountBase: bigint; traceId: string }) => {
    const exists = db.query("SELECT 1 AS one FROM payments WHERE nonce = ?").get(input.nonce);
    if (exists !== null) return "duplicate" as const;
    const t = BigInt(now().getTime());
    const since = t - BigInt(DAY_MS);
    const verdict = evaluateCaps(opts.caps, { amountBase: input.amountBase, origin: input.origin, ...spend(input.origin, since) });
    if (!verdict.ok) return "cap_exceeded" as const;
    db.query(
      "INSERT INTO payments (nonce, origin, route_id, amount_base, trace_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?)",
    ).run(input.nonce, input.origin, input.routeId, input.amountBase, input.traceId, t, t);
    return "reserved" as const;
  });

  const update = (nonce: string, set: string, params: (string | bigint | null)[], onlyFrom?: readonly LocalPaymentStatus[]): void => {
    const guard = onlyFrom === undefined ? "" : ` AND status IN (${onlyFrom.map((s) => `'${s}'`).join(",")})`;
    db.query(`UPDATE payments SET ${set}, updated_at = ? WHERE nonce = ?${guard}`).run(...params, BigInt(now().getTime()), nonce);
  };

  return {
    async reserve(input) {
      // .immediate(): BEGIN IMMEDIATE, so the spend is read under the write lock.
      return reserveTx.immediate(input);
    },
    async rereserve(input) {
      return rereserveTx.immediate(input);
    },
    async markSubmitted(nonce, signature) {
      update(nonce, "status = 'submitted', signature = ?", [signature], ["reserved"]);
    },
    async markClaimed(nonce, status, code) {
      update(nonce, "status = ?, code = ?", [status, code ?? null], ["submitted", "rejected", "served"]);
    },
    async release(nonce, reason) {
      update(nonce, "status = 'released', code = ?", [reason], ["reserved"]);
    },
    async spentSince(t) {
      return sum(`SELECT SUM(amount_base) AS total FROM payments WHERE ${COUNTED} AND created_at >= ?`, BigInt(t.getTime()));
    },
    get(nonce) {
      const r = db.query<Row, [string]>("SELECT * FROM payments WHERE nonce = ?").get(nonce);
      return r === null ? undefined : toPayment(r);
    },
    history(filter) {
      const where: string[] = [];
      const params: (string | bigint)[] = [];
      if (filter?.origin !== undefined) {
        where.push("origin = ?");
        params.push(filter.origin);
      }
      if (filter?.since !== undefined) {
        where.push("created_at >= ?");
        params.push(BigInt(filter.since.getTime()));
      }
      if (filter?.status !== undefined) {
        where.push("status = ?");
        params.push(filter.status);
      }
      const sql = `SELECT * FROM payments${where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`} ORDER BY created_at DESC`;
      return db
        .query<Row, (string | bigint)[]>(sql)
        .all(...params)
        .map(toPayment);
    },
    close() {
      db.close();
    },
  };
}
