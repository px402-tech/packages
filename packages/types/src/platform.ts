// file: packages/types/src/platform.ts
// Platform rules shared by the API, the edge Worker and later the web app: provider slugs and route keys. The database
// enforces the shape (platform.providers_slug_ck, routes_key_ck); the reserved list lives only here so it can change
// without a migration.
import { z } from "zod";

/**
 * Labels a provider may not take under devnet.x402.px402.tech. "demo" is the seeded builtin provider, which is created
 * by the baseline migration and never through the API.
 */
export const RESERVED_SLUGS = ["www", "api", "app", "admin", "mcp", "platform", "helius", "demo", "devnet", "mainnet"] as const;

const SLUG_SHAPE = /^[a-z][a-z0-9-]{1,19}$/;

/** A provider's host label. No "--" (route ids split on it) and no trailing "-", matching providers_slug_ck. */
export const ProviderSlugSchema = z
  .string()
  .regex(SLUG_SHAPE, "2 to 20 characters: a lowercase letter, then lowercase letters, digits or hyphens")
  .refine((s) => !s.includes("--") && !s.endsWith("-"), "no double hyphen and no trailing hyphen")
  .refine((s) => !(RESERVED_SLUGS as readonly string[]).includes(s), "this name is reserved");
export type ProviderSlug = z.infer<typeof ProviderSlugSchema>;

/** A route's key within its provider, matching routes_key_ck. At most 26 characters, so a 20 character slug plus "--" plus the key still fits RouteIdSchema's 48. */
export const RouteKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,25}$/, "2 to 26 characters: a lowercase letter, then lowercase letters, digits or hyphens")
  .refine((s) => !s.includes("--") && !s.endsWith("-"), "no double hyphen and no trailing hyphen");
export type RouteKey = z.infer<typeof RouteKeySchema>;

/** An org's handle (platform.orgs_slug_ck). Never a host label, so there is no reserved list. */
export const OrgSlugSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,39}$/, "2 to 40 characters: a lowercase letter, then lowercase letters, digits or hyphens")
  .refine((s) => !s.includes("--") && !s.endsWith("-"), "no double hyphen and no trailing hyphen");
export type OrgSlug = z.infer<typeof OrgSlugSchema>;

/**
 * A domain an org proves by DNS TXT (platform.domains_hostname_ck and domains_not_px402_ck). The last label starts with
 * a letter, so an IPv4 literal never matches; ":" and "[" are outside the alphabet, so neither does IPv6.
 */
export const HostnameSchema = z
  .string()
  .min(4)
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/, "a lowercase host name with at least two labels")
  .refine((h) => h !== "px402.tech" && !h.endsWith(".px402.tech"), "px402.tech cannot be claimed");

/** Route ids are `<slug>--<key>`, so they still fit RouteIdSchema and the claim message does not change. */
export const routeIdFor = (slug: string, key: string): string => `${slug}--${key}`;

export type ProviderKind = "builtin" | "upstream";
export type ProviderStatus = "pending" | "approved" | "rejected" | "suspended";

/**
 * Why an upstream URL is not allowed for a domain, or null when it is. Checked when a provider saves it (platform) and
 * again on every forward (payments), so a domain change can never leave a stale URL pointing elsewhere.
 */
export function upstreamUrlProblem(url: string, domain: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "not a URL";
  }
  if (u.protocol !== "https:") return "must be https";
  if (u.port !== "" && u.port !== "443") return "must use port 443";
  if (u.username !== "" || u.password !== "") return "must not carry credentials";
  if (u.search !== "" || u.hash !== "") return "must not carry a query or fragment";
  const host = u.hostname;
  if (/^[0-9.]+$/.test(host) || host.startsWith("[")) return "must be a host name, not an IP address";
  const d = domain.toLowerCase().replace(/\.$/, "");
  if (host !== d && !host.endsWith(`.${d}`)) return "host must be the verified domain or a subdomain of it";
  // The stored form, matching providers_kind_shape_ck: the parser above would also accept ":443" or an uppercase host,
  // which the database refuses, so the save-time check must refuse them too.
  if (url.length > 2048 || !/^https:\/\/[a-z0-9.-]+(\/[^?#\s]*)?$/.test(url))
    return "must be written as https://host/path in lowercase, with no port";
  return null;
}

/**
 * An invite code on a new user's first POST /platform/me (0010), bound into the Mint JWT by the web sign-in. The edge
 * passes this one x-px402-* header to /platform; any client may send one, and only an unused code admits anyone.
 */
export const INVITE_CODE_HEADER = "x-px402-invite-code";

/** Crockford base32: no I, L, O or U, so a code read aloud or copied by hand survives. 16 characters, 80 bits. */
const INVITE_CODE = /^[0-9A-HJKMNP-TV-Z]{16}$/;
export const INVITE_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * An invite code as people type it, as the one canonical spelling that is hashed: case, spaces and dashes are ignored,
 * and O, I and L read as 0, 1 and 1. Null when it cannot be a code.
 */
export function normalizeInviteCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return INVITE_CODE.test(code) ? code : null;
}

/** XXXX-XXXX-XXXX-XXXX, the way a code is shown. */
export const formatInviteCode = (code: string): string => code.replace(/(.{4})(?=.)/g, "$1-");

/**
 * Unix seconds from Postgres's clock when POST /platform/me ran: the MCP grant's sign-in time. wallet.owners
 * mcp_not_before is written by the same clock, so a revoke is compared against it without cross-host skew.
 */
export const SIGNED_IN_AT_HEADER = "x-px402-signed-in-at";
