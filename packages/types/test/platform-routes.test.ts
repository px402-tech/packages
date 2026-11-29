// The route contract schemas: one test per rule, so a loosened rule fails here before it reaches the database.
import { describe, expect, test } from "bun:test";
import {
  JsonSchemaDocSchema,
  MAX_ROUTES_PER_PROVIDER,
  RoutePathSchema,
  effectiveBounds,
  routeContractSchema,
  routeSpecSchema,
  toDraft,
  type PriceBounds,
} from "../src";

const bounds: PriceBounds = effectiveBounds("devnet", 10_000n);
const spec = routeSpecSchema(bounds);
const contract = routeContractSchema(bounds);

const route = (over: Record<string, unknown> = {}) => ({
  key: "weather",
  method: "GET",
  path: "/v1/weather/:city",
  price: 20_000,
  asset: "USDC",
  ...over,
});

const issues = (r: { success: boolean; error?: { issues: readonly { path: PropertyKey[]; message: string }[] } }) =>
  (r.error?.issues ?? []).map((i) => `${i.path.join(".")}: ${i.message}`);

describe("RoutePathSchema", () => {
  test("accepts literal and :param segments, 1 to 8 of them", () => {
    for (const p of ["/a", "/v1/weather/:city", "/a.b/~x/_y-z/:p_1/:qQ9", "/1/2/3/4/5/6/7/8"])
      expect(RoutePathSchema.safeParse(p).success).toBe(true);
  });
  test.each([
    ["no leading slash", "v1/x"],
    ["bare slash", "/"],
    ["empty segment", "/a//b"],
    ["trailing slash", "/a/"],
    ["nine segments", "/1/2/3/4/5/6/7/8/9"],
    ["a lone dot", "/a/./b"],
    ["dot dot segment", "/a/../b"],
    ["dot dot inside a segment", "/a..b"],
    ["a query", "/a?b=1"],
    ["a space", "/a b"],
    ["a percent escape", "/a%20b"],
    ["an uppercase param", "/:City"],
    ["an empty param", "/a/:"],
    ["a colon mid segment", "/a:b"],
    ["a duplicate param", "/:id/x/:id"],
  ])("refuses %s", (_name, p) => {
    expect(RoutePathSchema.safeParse(p).success).toBe(false);
  });
  test("refuses more than 200 characters", () => {
    expect(RoutePathSchema.safeParse(`/${"a".repeat(199)}`).success).toBe(true);
    expect(RoutePathSchema.safeParse(`/${"a".repeat(200)}`).success).toBe(false);
  });
});

describe("JsonSchemaDocSchema", () => {
  test("accepts a plain object; refuses arrays, null and primitives", () => {
    expect(JsonSchemaDocSchema.safeParse({ type: "object" }).success).toBe(true);
    for (const v of [[], null, "x", 1, true]) expect(JsonSchemaDocSchema.safeParse(v).success).toBe(false);
  });
  test("measures the jsonb text: 16384 bytes pass, one more fails", () => {
    // {"d": "<n chars>"} is 9 bytes of framing in jsonb::text.
    expect(JsonSchemaDocSchema.safeParse({ d: "x".repeat(16_384 - 9) }).success).toBe(true);
    expect(JsonSchemaDocSchema.safeParse({ d: "x".repeat(16_384 - 8) }).success).toBe(false);
    // Multi-byte characters count as UTF-8 bytes, not code units.
    expect(JsonSchemaDocSchema.safeParse({ d: "é".repeat(8_200) }).success).toBe(false);
  });
  test("refuses U+0000 in a value or a key, at any depth", () => {
    expect(JsonSchemaDocSchema.safeParse({ a: { b: ["ok", "x\u0000"] } }).success).toBe(false);
    expect(JsonSchemaDocSchema.safeParse({ a: { "k\u0000": 1 } }).success).toBe(false);
  });
});

describe("routeSpecSchema", () => {
  test("parses to a spec with a bigint price, an empty description and null schemas by default", () => {
    expect(spec.parse(route())).toEqual({
      key: "weather",
      method: "GET",
      path: "/v1/weather/:city",
      priceBase: 20_000n,
      asset: "USDC",
      description: "",
      input: null,
      output: null,
    });
  });
  test("a stored draft parses back to the same spec (the submit path)", () => {
    const parsed = spec.parse(route({ description: "Weather", input: { type: "object" } }));
    const draft = JSON.parse(JSON.stringify(toDraft(parsed))) as unknown;
    expect(spec.parse(draft)).toEqual(parsed);
  });
  test("every method in ROUTE_METHODS, nothing else", () => {
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE"]) expect(spec.safeParse(route({ method: m })).success).toBe(true);
    for (const m of ["HEAD", "OPTIONS", "get"]) expect(spec.safeParse(route({ method: m })).success).toBe(false);
  });
  test("the price is an integer or a decimal string inside the effective bounds", () => {
    expect(spec.parse(route({ price: "10000" })).priceBase).toBe(10_000n);
    expect(spec.parse(route({ price: 10_000_000 })).priceBase).toBe(10_000_000n);
    for (const price of [9_999, "9999", 10_000_001, 1.5, -10_000, "1e5", "", "0x2710", "12345678901234567890", null])
      expect(spec.safeParse(route({ price })).success).toBe(false);
  });
  test("the effective minimum follows MIN_ROUTE_PRICE_BASE, never below the devnet floor", () => {
    expect(routeSpecSchema(effectiveBounds("devnet", 0n)).safeParse(route({ price: 1_000 })).success).toBe(true);
    expect(routeSpecSchema(effectiveBounds("devnet", 0n)).safeParse(route({ price: 999 })).success).toBe(false);
    expect(routeSpecSchema(effectiveBounds("devnet", 50_000n)).safeParse(route({ price: 20_000 })).success).toBe(false);
  });
  test("the asset is USDC only", () => {
    expect(spec.safeParse(route({ asset: "SOL" })).success).toBe(false);
  });
  test("the key follows RouteKeySchema", () => {
    for (const key of ["W", "a", "a--b", "a-", `a${"b".repeat(26)}`]) expect(spec.safeParse(route({ key })).success).toBe(false);
  });
  test("the description is at most 1000 characters; unknown fields are refused", () => {
    expect(spec.safeParse(route({ description: "d".repeat(1000) })).success).toBe(true);
    expect(spec.safeParse(route({ description: "d".repeat(1001) })).success).toBe(false);
    expect(spec.safeParse(route({ extra: 1 })).success).toBe(false);
  });
  test("input and output go through JsonSchemaDocSchema", () => {
    expect(spec.safeParse(route({ output: [] })).success).toBe(false);
    expect(spec.safeParse(route({ input: { d: "\u0000" } })).success).toBe(false);
  });
});

describe("routeContractSchema", () => {
  test("version 1 with 1 to 50 routes", () => {
    expect(contract.safeParse({ version: 1, routes: [route()] }).success).toBe(true);
    expect(contract.safeParse({ version: 2, routes: [route()] }).success).toBe(false);
    expect(contract.safeParse({ version: 1, routes: [] }).success).toBe(false);
    const many = Array.from({ length: MAX_ROUTES_PER_PROVIDER + 1 }, (_, i) => route({ key: `r${i}`, path: `/r/${i}` }));
    expect(contract.safeParse({ version: 1, routes: many.slice(0, MAX_ROUTES_PER_PROVIDER) }).success).toBe(true);
    expect(contract.safeParse({ version: 1, routes: many }).success).toBe(false);
    expect(contract.safeParse({ version: 1, routes: [route()], extra: true }).success).toBe(false);
  });
  test("refuses a duplicate key, naming both entries", () => {
    const r = contract.safeParse({ version: 1, routes: [route(), route({ path: "/other" })] });
    expect(issues(r)).toEqual(["routes.1.key: duplicate of routes[0]"]);
  });
  test("refuses two routes one request could match, and allows a different method or segment count", () => {
    const r = contract.safeParse({
      version: 1,
      routes: [route(), route({ key: "today", path: "/v1/:kind" }), route({ key: "paris", path: "/v1/weather/paris" })],
    });
    expect(issues(r)).toEqual(["routes.2.path: overlaps routes[0] (GET /v1/weather/:city)"]);
    const ok = contract.safeParse({
      version: 1,
      routes: [route(), route({ key: "post", method: "POST" }), route({ key: "deep", path: "/v1/weather/:city/hourly" })],
    });
    expect(ok.success).toBe(true);
  });
  test("an issue inside a route carries its index, so the API can answer routes[i].field", () => {
    const r = contract.safeParse({ version: 1, routes: [route(), route({ key: "bb", path: "/b/", price: 1 })] });
    expect(issues(r).map((i) => i.split(":")[0])).toEqual(["routes.1.path", "routes.1.price"]);
  });
});
