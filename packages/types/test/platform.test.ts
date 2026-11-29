import { describe, expect, test } from "bun:test";
import { HostnameSchema, OrgSlugSchema, ProviderSlugSchema, RESERVED_SLUGS, RouteIdSchema, RouteKeySchema, routeIdFor } from "../src";

describe("provider slugs", () => {
  test.each(["ab", "acme", "acme-labs", "a1", "x".repeat(20)])("accepts %s", (slug) => {
    expect(ProviderSlugSchema.safeParse(slug).success).toBe(true);
  });
  test.each(["a", "1acme", "Acme", "acme_labs", "ac--me", "acme-", "x".repeat(21), "acme.dev", ""])("refuses %s", (slug) => {
    expect(ProviderSlugSchema.safeParse(slug).success).toBe(false);
  });
  test("every reserved name is refused, including the seeded demo provider", () => {
    for (const slug of RESERVED_SLUGS) expect(ProviderSlugSchema.safeParse(slug).success).toBe(false);
    expect(RESERVED_SLUGS).toContain("demo");
  });
});

describe("route keys and ids", () => {
  test("a maximal slug and key still make a valid route id", () => {
    const slug = "a".repeat(20);
    const key = "b".repeat(26);
    expect(RouteKeySchema.safeParse(key).success).toBe(true);
    expect(RouteIdSchema.safeParse(routeIdFor(slug, key)).success).toBe(true);
    expect(RouteKeySchema.safeParse("b".repeat(27)).success).toBe(false);
  });
  test.each(["Weather", "1x", "w", "we--ather", "weather-", "we_ather"])("refuses key %s", (key) => {
    expect(RouteKeySchema.safeParse(key).success).toBe(false);
  });
});

describe("org slugs", () => {
  test.each(["px402", "ab", "acme-labs", "a".repeat(40)])("accepts %s", (slug) => {
    expect(OrgSlugSchema.safeParse(slug).success).toBe(true);
  });
  test.each(["a", "1acme", "Acme", "ac--me", "acme-", "a".repeat(41), ""])("refuses %s", (slug) => {
    expect(OrgSlugSchema.safeParse(slug).success).toBe(false);
  });
  test("the 0003 backfill shape fits: org- plus a lowercased ULID", () => {
    expect(OrgSlugSchema.safeParse(`org-${"01JD0000000000000000000000".toLowerCase()}`).success).toBe(true);
  });
});

describe("hostnames", () => {
  test.each(["acme.dev", "api.acme-test.dev", "a.io", "x1.example.co.uk"])("accepts %s", (h) => {
    expect(HostnameSchema.safeParse(h).success).toBe(true);
  });
  test.each(["acme", "Acme.dev", "acme.dev.", "1.2.3.4", "[::1]", "-a.dev", "a-.dev", "px402.tech", "evil.px402.tech", "a.b", "a_b.dev"])(
    "refuses %s",
    (h) => {
      expect(HostnameSchema.safeParse(h).success).toBe(false);
    },
  );
  test("notpx402.tech is someone else's domain", () => {
    expect(HostnameSchema.safeParse("notpx402.tech").success).toBe(true);
  });
});
