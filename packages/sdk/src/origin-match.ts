// file: packages/sdk/src/origin-match.ts
// PX402_ALLOWED_ORIGINS entries. An exact entry keeps plain string equality with the request origin,
// as before. A wildcard entry `https://*.<suffix>` stands for exactly one more DNS label in front of the suffix: never
// the bare suffix, never two labels, never another scheme or a port, so `*.x402.px402.tech` cannot reach
// `a.b.x402.px402.tech` or `x402.px402.tech.attacker.com`.
import { AgentError } from "./errors";

export type OriginPattern = { readonly kind: "exact"; readonly origin: string } | { readonly kind: "wildcard"; readonly suffix: string };

const WILDCARD = /^https:\/\/\*\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/;
/** One letters-digits-hyphen label, as `new URL().origin` prints it (lowercase, punycode). */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Throws SDK_CONFIG_INVALID for a `*` anywhere other than the whole first label of an https origin. */
export function parseOriginPattern(entry: string): OriginPattern {
  if (!entry.includes("*")) return { kind: "exact", origin: entry };
  const m = WILDCARD.exec(entry);
  if (m === null || m[1] === undefined) {
    throw new AgentError(
      "SDK_CONFIG_INVALID",
      `allowed origin ${entry} is not a valid wildcard; use https://*.example.com (one label, no port, no path)`,
    );
  }
  return { kind: "wildcard", suffix: m[1] };
}

function matches(p: OriginPattern, origin: string): boolean {
  if (p.kind === "exact") return p.origin === origin;
  const prefix = "https://";
  const tail = `.${p.suffix}`;
  if (!origin.startsWith(prefix) || !origin.endsWith(tail)) return false;
  return LABEL.test(origin.slice(prefix.length, origin.length - tail.length));
}

/**
 * True when some entry allows `origin`. An entry that does not parse never matches, so a caller that skipped the load
 * check still fails closed; config loading reports it instead.
 */
export function originAllowed(entries: readonly string[], origin: string): boolean {
  return entries.some((entry) => {
    let p: OriginPattern;
    try {
      p = parseOriginPattern(entry);
    } catch {
      return false;
    }
    return matches(p, origin);
  });
}

/** perOriginDailyBase is looked up by the exact request origin, so a wildcard key would silently cap nothing. */
export function assertExactOriginKeys(keys: readonly string[]): void {
  const wildcard = keys.find((k) => k.includes("*"));
  if (wildcard !== undefined)
    throw new AgentError("SDK_CONFIG_INVALID", `perOriginDailyBase key ${wildcard} is a wildcard; per-origin caps take exact origins only`);
}
