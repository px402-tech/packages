// PX402_ALLOWED_ORIGINS wildcards stand for exactly one label in front of an exact suffix; exact entries are
// unchanged; malformed wildcards fail at load; per-origin caps stay exact-keyed.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaidFetch, loadAgentSdkConfig, openJournal, originAllowed, parseOriginPattern, type CapsPolicy } from "../src";
import { capsFilePath, readStoredCaps, validateCaps, writeStoredCaps } from "../src/caps";
import { fakeWallet } from "./support/fake-wallet";

const W = "https://*.x402.px402.tech";

describe("parseOriginPattern", () => {
  test("an entry without * is exact, whatever it looks like (behaviour unchanged)", () => {
    for (const entry of ["https://api.example.com", "http://provider.test", "https://a.example:8443"])
      expect(parseOriginPattern(entry)).toEqual({ kind: "exact", origin: entry });
  });

  test("a wildcard is * as the whole first label of an https origin with at least two suffix labels", () => {
    expect(parseOriginPattern(W)).toEqual({ kind: "wildcard", suffix: "x402.px402.tech" });
    expect(parseOriginPattern("https://*.example.com")).toEqual({ kind: "wildcard", suffix: "example.com" });
  });

  test.each([
    "https://*.com", // one suffix label
    "http://*.example.com", // not https
    "https://*.example.com:443", // port
    "https://*.example.com/", // path
    "https://*.*.example.com", // nested
    "https://a.*.example.com", // not the first label
    "https://*a.example.com", // part of a label
    "https://*", // no suffix
    "*", // bare
    "https://*.Example.com", // not lowercase, never equal to an origin
  ])("%s is refused", (entry) => {
    expect(() => parseOriginPattern(entry)).toThrow(expect.objectContaining({ code: "SDK_CONFIG_INVALID" }));
  });
});

describe("originAllowed", () => {
  test("one label in front of the exact suffix matches", () => {
    expect(originAllowed([W], "https://devnet.x402.px402.tech")).toBe(true);
    expect(originAllowed([W], "https://acme-1.x402.px402.tech")).toBe(true);
  });

  test.each([
    "https://x402.px402.tech", // the bare suffix
    "https://a.b.x402.px402.tech", // two labels
    "https://evil-devnet.x402.px402.tech.attacker.com", // suffix inside another host
    "https://devnetx402.px402.tech", // no dot before the suffix
    "http://devnet.x402.px402.tech", // http
    "https://devnet.x402.px402.tech:8443", // port
    "https://-bad.x402.px402.tech", // not a label
    "https://.x402.px402.tech", // empty label
  ])("%s does not match", (origin) => {
    expect(originAllowed([W], origin)).toBe(false);
  });

  test("exact entries match by equality only, and a malformed entry never matches", () => {
    expect(originAllowed(["https://p.example"], "https://p.example")).toBe(true);
    expect(originAllowed(["https://p.example"], "https://q.p.example")).toBe(false);
    expect(originAllowed(["https://*.com"], "https://evil.com")).toBe(false);
    expect(originAllowed([], "https://p.example")).toBe(false);
  });
});

describe("loading and caps", () => {
  const base = { PX402_NETWORK: "devnet", PX402_HELIUS_RPC_URL: "https://rpc.example", PX402_MAX_PRICE_BASE: "10000" };

  test("a valid wildcard loads next to exact entries", () => {
    expect(loadAgentSdkConfig({ ...base, PX402_ALLOWED_ORIGINS: `https://api.example.com, ${W}` }).PX402_ALLOWED_ORIGINS).toEqual([
      "https://api.example.com",
      W,
    ]);
  });

  test("a malformed wildcard is a config error at load", () => {
    expect(() => loadAgentSdkConfig({ ...base, PX402_ALLOWED_ORIGINS: "https://api.example.com,https://*.*.example.com" })).toThrow(
      expect.objectContaining({ code: "SDK_CONFIG_INVALID" }),
    );
  });

  test("a wildcard key in perOriginDailyBase is refused before any request", () => {
    const caps: CapsPolicy = { perRequestBase: 10n, dailyBase: 10n, totalBase: 10n, perOriginDailyBase: { [W]: 5n } };
    expect(() =>
      createPaidFetch({
        wallet: fakeWallet(),
        journal: openJournal({ path: ":memory:", caps }),
        caps,
        network: "devnet",
        maxPriceBase: 10n,
        allowedOrigins: [W],
      }),
    ).toThrow(expect.objectContaining({ code: "SDK_CONFIG_INVALID" }));
  });

  test("caps.ts refuses a wildcard perOriginDailyBase key on set and on read", () => {
    const caps: CapsPolicy = { perRequestBase: 10n, dailyBase: 10n, totalBase: 10n, perOriginDailyBase: { [W]: 5n } };
    const invalid = expect.objectContaining({ code: "SDK_CONFIG_INVALID" });
    expect(() => validateCaps(caps)).toThrow(invalid);
    const home = mkdtempSync(join(tmpdir(), "px402-caps-"));
    expect(() => writeStoredCaps(home, "default", caps)).toThrow(invalid);
    // A hand-edited file skips writeStoredCaps, so the read checks again.
    mkdirSync(join(home, "default"), { recursive: true });
    writeFileSync(
      capsFilePath(home, "default"),
      JSON.stringify({ v: 1, perRequestBase: "10", dailyBase: "10", totalBase: "10", perOriginDailyBase: { [W]: "5" } }),
    );
    expect(() => readStoredCaps(home, "default")).toThrow(invalid);
  });
});
