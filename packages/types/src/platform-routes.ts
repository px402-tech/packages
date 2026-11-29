// file: packages/types/src/platform-routes.ts
// The provider route contract: the JSON file a provider imports, the draft form the server stores,
// and the rules shared by the API, the CLI's local check and the admin review. Price bounds are runtime config
// (MIN_ROUTE_PRICE_BASE), so the schemas are built per bounds rather than exported as constants.
import { z } from "zod";
import type { HttpMethod } from "./common";
import { RouteKeySchema } from "./platform";

export const ROUTE_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const satisfies readonly HttpMethod[];
export const ROUTE_PRICE_BOUNDS = { devnet: { min: 1_000n, max: 10_000_000n } } as const;
export const MAX_ROUTES_PER_PROVIDER = 50;
/** platform.route_versions_schemas_ck measures octet_length(jsonb::text), so the check here measures the same text. */
export const MAX_SCHEMA_BYTES = 16_384;

export interface PriceBounds {
  readonly min: bigint;
  readonly max: bigint;
}

/** Payments refuses a price below MIN_ROUTE_PRICE_BASE, so a route priced under it would never be served. */
export const effectiveBounds = (network: "devnet", minRoutePriceBase: bigint): PriceBounds => {
  const b = ROUTE_PRICE_BOUNDS[network];
  return { min: b.min > minRoutePriceBase ? b.min : minRoutePriceBase, max: b.max };
};

export type JsonObject = { readonly [key: string]: unknown };

export interface RouteSpec {
  readonly key: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly priceBase: bigint;
  readonly asset: "USDC";
  readonly description: string;
  readonly input: JsonObject | null;
  readonly output: JsonObject | null;
}

/** The stored form of a draft: a bigint would make JSON.stringify throw, so the price is a decimal string. */
export interface RouteDraft {
  readonly key: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly price: string;
  readonly asset: "USDC";
  readonly description: string;
  readonly input: JsonObject | null;
  readonly output: JsonObject | null;
}

export interface RouteContract {
  readonly version: 1;
  readonly routes: readonly RouteSpec[];
}

const PATH_LITERAL = /^[A-Za-z0-9._~-]+$/;
const PATH_PARAM = /^:[a-z][A-Za-z0-9_]*$/;
const MAX_PATH_SEGMENTS = 8;

/**
 * A route pattern as payments matches it: "/"-separated literal or ":param" segments. Every rule here is also what
 * route_versions_path_ck checks, plus the ones the CHECK cannot express (a lone "." segment, repeated param names).
 */
export const RoutePathSchema: z.ZodType<string> = z
  .string()
  .max(200, "at most 200 characters")
  .superRefine((path, ctx) => {
    const problem = routePathProblem(path);
    if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
  });

function routePathProblem(path: string): string | null {
  if (!path.startsWith("/")) return "must start with /";
  if (path.includes("..")) return 'must not contain ".."';
  const segments = path.slice(1).split("/");
  if (segments.length > MAX_PATH_SEGMENTS) return `at most ${MAX_PATH_SEGMENTS} segments`;
  const params = new Set<string>();
  for (const seg of segments) {
    if (seg === "") return "no empty segment (no bare /, no //, no trailing /)";
    if (seg === ".") return 'no "." segment';
    if (PATH_PARAM.test(seg)) {
      if (params.has(seg)) return `parameter ${seg} appears twice`;
      params.add(seg);
    } else if (!PATH_LITERAL.test(seg)) {
      return `segment "${seg}" must be letters, digits and ._~- or a :param starting with a lowercase letter`;
    }
  }
  return null;
}

const isPlainObject = (v: unknown): v is JsonObject => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** Postgres refuses U+0000 in jsonb text (22P05), so it is refused here with a message instead of a server error. */
function containsNul(v: unknown): boolean {
  if (typeof v === "string") return v.includes("\u0000");
  if (Array.isArray(v)) return v.some(containsNul);
  if (v !== null && typeof v === "object") return Object.entries(v).some(([k, x]) => k.includes("\u0000") || containsNul(x));
  return false;
}

/** A published JSON Schema document. Stored and published only; requests are not validated against it in v1. */
export const JsonSchemaDocSchema: z.ZodType<JsonObject> = z
  .custom<JsonObject>(isPlainObject, "must be a JSON object")
  .superRefine((doc, ctx) => {
    if (containsNul(doc)) ctx.addIssue({ code: "custom", message: "must not contain U+0000" });
    else if (jsonbTextBytes(doc) > MAX_SCHEMA_BYTES) ctx.addIssue({ code: "custom", message: `at most ${MAX_SCHEMA_BYTES} bytes as JSON` });
  });

/** A price in base units: a JSON integer, or a decimal string for values a client prefers not to send as a number. */
function priceSchema(bounds: PriceBounds) {
  return z
    .union([z.number().int().nonnegative(), z.string().regex(/^[0-9]{1,19}$/, "a decimal integer string")])
    .transform((v) => BigInt(v))
    .refine((p) => p >= bounds.min && p <= bounds.max, `must be between ${bounds.min} and ${bounds.max} base units`);
}

/**
 * One route of the contract file, and also the stored draft read back: RouteDraft has exactly these keys (price as a
 * string, input and output null when absent), so a draft parses again under the current bounds at submit.
 */
export function routeSpecSchema(bounds: PriceBounds): z.ZodType<RouteSpec> {
  return z
    .strictObject({
      key: RouteKeySchema,
      method: z.enum(ROUTE_METHODS),
      path: RoutePathSchema,
      price: priceSchema(bounds),
      asset: z.literal("USDC"),
      description: z.string().max(1000).default(""),
      input: JsonSchemaDocSchema.nullable().optional(),
      output: JsonSchemaDocSchema.nullable().optional(),
    })
    .transform((r): RouteSpec => ({
      key: r.key,
      method: r.method,
      path: r.path,
      priceBase: r.price,
      asset: r.asset,
      description: r.description,
      input: r.input ?? null,
      output: r.output ?? null,
    }));
}

/** The whole file: keys unique, and no two routes that one request path could match (the gateway would pick by id order). */
export function routeContractSchema(bounds: PriceBounds): z.ZodType<RouteContract> {
  return z
    .strictObject({
      version: z.literal(1),
      routes: z.array(routeSpecSchema(bounds)).min(1).max(MAX_ROUTES_PER_PROVIDER),
    })
    .superRefine((contract, ctx) => {
      const firstIndex = new Map<string, number>();
      contract.routes.forEach((route, i) => {
        const seen = firstIndex.get(route.key);
        if (seen === undefined) firstIndex.set(route.key, i);
        else ctx.addIssue({ code: "custom", path: ["routes", i, "key"], message: `duplicate of routes[${seen}]` });
        for (let j = 0; j < i; j += 1) {
          const other = contract.routes[j] as RouteSpec;
          if (patternsOverlap(route, other))
            ctx.addIssue({ code: "custom", path: ["routes", i, "path"], message: `overlaps routes[${j}] (${other.method} ${other.path})` });
        }
      });
    });
}

export function toDraft(s: RouteSpec): RouteDraft {
  return {
    key: s.key,
    method: s.method,
    path: s.path,
    price: s.priceBase.toString(),
    asset: s.asset,
    description: s.description,
    input: s.input,
    output: s.output,
  };
}

/**
 * The content of a spec or draft as one comparable string: keys sorted at every depth (jsonb reorders them anyway),
 * the price as a decimal string, and the route key left out, so a re-import of the same file writes nothing.
 */
export function canonicalContent(s: RouteSpec | RouteDraft): string {
  const price = "priceBase" in s ? s.priceBase.toString() : s.price;
  return sortedJson({
    method: s.method,
    path: s.path,
    price,
    asset: s.asset,
    description: s.description,
    input: s.input,
    output: s.output,
  });
}

function sortedJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => sortedJson(x === undefined ? null : x)).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${sortedJson(x)}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * True when one concrete request path could match both patterns. Exact for the payments matcher: there are no
 * wildcards, and a `:param` matches exactly one non-empty segment.
 */
export function patternsOverlap(a: { method: string; path: string }, b: { method: string; path: string }): boolean {
  if (a.method !== b.method) return false;
  const sa = a.path.split("/");
  const sb = b.path.split("/");
  if (sa.length !== sb.length) return false;
  return sa.every((x, i) => {
    const y = sb[i] as string;
    return x === y || x.startsWith(":") || y.startsWith(":");
  });
}

/**
 * UTF-8 length of Postgres' jsonb::text for a JSON value: ", " between items, ": " after keys, and numbers in plain
 * decimal (jsonb stores numeric, which never prints an exponent). Strings escape the way JSON.stringify does.
 */
export function jsonbTextBytes(v: unknown): number {
  return new TextEncoder().encode(jsonbText(v)).length;
}

function jsonbText(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => jsonbText(x === undefined ? null : x)).join(", ")}]`;
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}: ${jsonbText(x)}`).join(", ")}}`;
  }
  if (typeof v === "number") return plainDecimal(JSON.stringify(v));
  return JSON.stringify(v);
}

/** "1e+21" -> "1000000000000000000000", "1.5e-7" -> "0.00000015"; anything without an exponent is returned as is. */
function plainDecimal(n: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(n);
  if (m === null) return n;
  const [, sign, int = "", frac = "", exp = "0"] = m;
  const digits = int + frac;
  const point = int.length + Number(exp);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}
