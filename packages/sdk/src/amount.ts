// file: packages/sdk/src/amount.ts
import { AgentError } from "./errors";

/** "1.25" to 1250000n. USDC has 6 decimals; more precision than that is refused, never rounded. */
export function parseUsdc(text: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (m === null) throw new AgentError("SDK_INVALID_AMOUNT", `invalid USDC amount "${text}" (up to 6 decimals)`);
  const base = BigInt(m[1] ?? "0") * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
  if (base <= 0n) throw new AgentError("SDK_INVALID_AMOUNT", "amount must be greater than zero");
  return base;
}

export function formatUsdc(base: bigint): string {
  const whole = base / 1_000_000n;
  const frac = (base % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac === "" ? whole.toString() : `${whole}.${frac}`;
}
