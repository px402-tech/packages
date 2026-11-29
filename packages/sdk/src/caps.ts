// file: packages/sdk/src/caps.ts
// Caps protect the agent's own operator; the provider cannot enforce them and does not try. Stored
// locally by `px402 caps set`; PX402_CAP_* env values override what was stored. With no caps at all the SDK refuses to pay.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { BaseUnitsStringSchema } from "@px402-tech/types";
import { AgentError } from "./errors";
import { assertExactOriginKeys } from "./origin-match";
import { profileDir } from "./store";

export interface CapsPolicy {
  readonly perRequestBase: bigint;
  readonly dailyBase: bigint;
  readonly totalBase: bigint;
  readonly perOriginDailyBase?: Readonly<Record<string, bigint>>; // optional per provider origin
}

/** What the journal knows when a reservation is asked for; computed inside the same transaction. */
export interface SpendSnapshot {
  readonly amountBase: bigint;
  readonly origin: string;
  readonly spentDayBase: bigint;
  readonly spentTotalBase: bigint;
  readonly spentOriginDayBase: bigint;
}

export type CapVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "per_request" | "daily" | "total" | "origin_daily" };

/** Pure: one place decides whether a payment fits, so the journal transaction and the tests share it. */
export function evaluateCaps(caps: CapsPolicy, s: SpendSnapshot): CapVerdict {
  if (s.amountBase > caps.perRequestBase) return { ok: false, reason: "per_request" };
  if (s.spentDayBase + s.amountBase > caps.dailyBase) return { ok: false, reason: "daily" };
  if (s.spentTotalBase + s.amountBase > caps.totalBase) return { ok: false, reason: "total" };
  const originCap = caps.perOriginDailyBase?.[s.origin];
  if (originCap !== undefined && s.spentOriginDayBase + s.amountBase > originCap) return { ok: false, reason: "origin_daily" };
  return { ok: true };
}

const StoredCapsSchema = z.strictObject({
  v: z.literal(1),
  perRequestBase: BaseUnitsStringSchema,
  dailyBase: BaseUnitsStringSchema,
  totalBase: BaseUnitsStringSchema,
  perOriginDailyBase: z.record(z.string(), BaseUnitsStringSchema).optional(),
});

export const capsFilePath = (home: string, profile: string): string => join(profileDir(home, profile), "caps.json");

export function validateCaps(c: CapsPolicy): CapsPolicy {
  if (c.perRequestBase <= 0n || c.dailyBase <= 0n || c.totalBase <= 0n)
    throw new AgentError("SDK_CONFIG_INVALID", "caps must be greater than zero");
  if (c.perRequestBase > c.dailyBase) throw new AgentError("SDK_CONFIG_INVALID", "per-request cap exceeds daily cap");
  if (c.dailyBase > c.totalBase) throw new AgentError("SDK_CONFIG_INVALID", "daily cap exceeds total cap");
  assertExactOriginKeys(Object.keys(c.perOriginDailyBase ?? {}));
  return c;
}

export function writeStoredCaps(home: string, profile: string, caps: CapsPolicy): string {
  validateCaps(caps);
  const path = capsFilePath(home, profile);
  mkdirSync(profileDir(home, profile), { recursive: true, mode: 0o700 });
  const body: z.input<typeof StoredCapsSchema> = {
    v: 1,
    perRequestBase: caps.perRequestBase.toString(),
    dailyBase: caps.dailyBase.toString(),
    totalBase: caps.totalBase.toString(),
    ...(caps.perOriginDailyBase === undefined
      ? {}
      : { perOriginDailyBase: Object.fromEntries(Object.entries(caps.perOriginDailyBase).map(([k, v]) => [k, v.toString()])) }),
  };
  writeFileSync(path, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  return path;
}

export function readStoredCaps(home: string, profile: string): CapsPolicy | undefined {
  let raw: string;
  try {
    raw = readFileSync(capsFilePath(home, profile), "utf8");
  } catch {
    return undefined;
  }
  const parsed = StoredCapsSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new AgentError("SDK_CONFIG_INVALID", "caps.json is not valid; run `px402 caps set` again");
  const p = parsed.data;
  // A hand-edited caps.json must not slip a wildcard key past `px402 caps set`: it would cap nothing.
  assertExactOriginKeys(Object.keys(p.perOriginDailyBase ?? {}));
  return {
    perRequestBase: BigInt(p.perRequestBase),
    dailyBase: BigInt(p.dailyBase),
    totalBase: BigInt(p.totalBase),
    ...(p.perOriginDailyBase === undefined
      ? {}
      : { perOriginDailyBase: Object.fromEntries(Object.entries(p.perOriginDailyBase).map(([k, v]) => [k, BigInt(v)])) }),
  };
}

export interface CapsEnv {
  readonly PX402_CAP_PER_REQUEST_BASE?: bigint | undefined;
  readonly PX402_CAP_DAILY_BASE?: bigint | undefined;
  readonly PX402_CAP_TOTAL_BASE?: bigint | undefined;
}

/** Env overrides the stored value field by field. A missing field with nothing stored means no caps: refuse to pay. */
export function resolveCaps(env: CapsEnv, stored: CapsPolicy | undefined): CapsPolicy {
  const perRequestBase = env.PX402_CAP_PER_REQUEST_BASE ?? stored?.perRequestBase;
  const dailyBase = env.PX402_CAP_DAILY_BASE ?? stored?.dailyBase;
  const totalBase = env.PX402_CAP_TOTAL_BASE ?? stored?.totalBase;
  if (perRequestBase === undefined || dailyBase === undefined || totalBase === undefined) {
    throw new AgentError(
      "SDK_CAP_EXCEEDED",
      "no spending caps are set; run `px402 caps set --per-request <usdc> --daily <usdc> --total <usdc>`",
    );
  }
  return validateCaps({
    perRequestBase,
    dailyBase,
    totalBase,
    ...(stored?.perOriginDailyBase === undefined ? {} : { perOriginDailyBase: stored.perOriginDailyBase }),
  });
}
