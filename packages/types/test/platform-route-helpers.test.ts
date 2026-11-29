// The pure route contract helpers WP0 ships for real (the schemas arrive with WP3 in platform-routes.test.ts).
import { describe, expect, test } from "bun:test";
import { canonicalContent, effectiveBounds, jsonbTextBytes, patternsOverlap, toDraft, type RouteSpec } from "../src";

const spec = (over: Partial<RouteSpec> = {}): RouteSpec => ({
  key: "weather",
  method: "GET",
  path: "/v1/weather/:city",
  priceBase: 20_000n,
  asset: "USDC",
  description: "Weather by city",
  input: { type: "object", properties: { city: { type: "string" } } },
  output: null,
  ...over,
});

describe("effectiveBounds", () => {
  test("the env minimum wins when it is above the devnet floor, never below it", () => {
    expect(effectiveBounds("devnet", 10_000n)).toEqual({ min: 10_000n, max: 10_000_000n });
    expect(effectiveBounds("devnet", 500n)).toEqual({ min: 1_000n, max: 10_000_000n });
  });
});

describe("patternsOverlap", () => {
  const p = (method: string, path: string) => ({ method, path });
  test("a param overlaps any literal or param at the same index", () => {
    expect(patternsOverlap(p("GET", "/a/:x"), p("GET", "/a/b"))).toBe(true);
    expect(patternsOverlap(p("GET", "/a/:x"), p("GET", "/a/:y"))).toBe(true);
    expect(patternsOverlap(p("GET", "/:k/today"), p("GET", "/weather/:city"))).toBe(true);
  });
  test("different methods, segment counts or literals never overlap", () => {
    expect(patternsOverlap(p("GET", "/a/:x"), p("POST", "/a/:x"))).toBe(false);
    expect(patternsOverlap(p("GET", "/a/:x"), p("GET", "/a/:x/c"))).toBe(false);
    expect(patternsOverlap(p("GET", "/a/b"), p("GET", "/a/c"))).toBe(false);
  });
});

describe("toDraft and canonicalContent", () => {
  test("a draft carries the price as a decimal string and survives JSON", () => {
    const draft = toDraft(spec());
    expect(draft.price).toBe("20000");
    expect(JSON.parse(JSON.stringify(draft))).toEqual(draft);
  });
  test("a spec and its draft are the same content, whatever the key order or route key", () => {
    const reordered = spec({ key: "other", input: { properties: { city: { type: "string" } }, type: "object" } });
    expect(canonicalContent(toDraft(spec()))).toBe(canonicalContent(spec()));
    expect(canonicalContent(reordered)).toBe(canonicalContent(spec()));
  });
  test("a price, path or schema change is a content change", () => {
    const base = canonicalContent(spec());
    expect(canonicalContent(spec({ priceBase: 20_001n }))).not.toBe(base);
    expect(canonicalContent(spec({ path: "/v1/weather/:town" }))).not.toBe(base);
    expect(canonicalContent(spec({ output: {} }))).not.toBe(base);
  });
});

describe("jsonbTextBytes", () => {
  test("uses jsonb::text separators and plain decimals", () => {
    expect(jsonbTextBytes({ a: 1, b: [true, null] })).toBe('{"a": 1, "b": [true, null]}'.length);
    expect(jsonbTextBytes({})).toBe(2);
    expect(jsonbTextBytes([1e21])).toBe(`[${"1".padEnd(22, "0")}]`.length);
    expect(jsonbTextBytes(1.5e-7)).toBe("0.00000015".length);
  });
  test("counts UTF-8 bytes and JSON escapes", () => {
    expect(jsonbTextBytes("é")).toBe(4);
    expect(jsonbTextBytes('a"\n')).toBe('"a\\"\\n"'.length);
  });
});
