// The scheme plugged into wrapFetchWithPayment (test plan item 13), against an in-process provider.
import { describe, expect, test } from "bun:test";
import { PAID_REJECTION_CODES } from "@px402-tech/types";
import { createPaidFetch, openJournal, type CapsPolicy } from "../src";
import { fakeProvider } from "./support/fake-provider";
import { fakeWallet } from "./support/fake-wallet";

const caps: CapsPolicy = { perRequestBase: 50_000n, dailyBase: 500_000n, totalBase: 5_000_000n };
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function setup(opts: { priceBase?: string; allowedOrigins?: string[] | undefined; maxPriceBase?: bigint; expiresInSeconds?: number } = {}) {
  const provider = fakeProvider({
    ...(opts.priceBase === undefined ? {} : { priceBase: opts.priceBase }),
    ...(opts.expiresInSeconds === undefined ? {} : { expiresInSeconds: opts.expiresInSeconds }),
  });
  const wallet = fakeWallet();
  const journal = openJournal({ path: ":memory:", caps });
  const sleeps: number[] = [];
  const paid = createPaidFetch({
    wallet,
    journal,
    caps,
    network: "devnet",
    maxPriceBase: opts.maxPriceBase ?? 20_000n,
    allowedOrigins: "allowedOrigins" in opts ? opts.allowedOrigins : ["http://provider.test"],
    userAgent: "px402",
    fetch: provider.fetch,
    sleep: async (ms) => void sleeps.push(ms),
    retry: { baseDelayMs: 100, maxDelayMs: 400 },
  });
  return { provider, wallet, journal, paid, sleeps };
}

describe("createPaidFetch", () => {
  test("402, one private transfer, claim, 200 with PAYMENT-RESPONSE; the journal says served", async () => {
    const { provider, wallet, journal, paid } = setup();
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(200);
    expect(res.headers.get("payment-response")).not.toBeNull();
    expect(wallet.transfers).toHaveLength(1);
    const [entry] = journal.history();
    expect(entry).toMatchObject({ status: "served", origin: "http://provider.test", routeId: "demo", amountBase: 10_000n });
    expect(provider.seen).toHaveLength(2);
  });

  test("a fixed user agent and one own ULID per paid call as x-request-id on both requests, kept in the journal", async () => {
    const { provider, journal, paid } = setup();
    await paid("http://provider.test/paid/demo");
    const [first, second] = provider.seen;
    expect(first?.userAgent).toBe("px402");
    expect(second?.userAgent).toBe("px402");
    expect(first?.requestId).toMatch(ULID);
    expect(second?.requestId).toBe(first?.requestId ?? "x");
    expect(journal.history()[0]?.traceId).toBe(first?.requestId ?? "x");
    await paid("http://provider.test/paid/demo");
    expect(provider.seen[2]?.requestId).not.toBe(first?.requestId ?? "x"); // a new call, a new ULID
  });

  test("price above PX402_MAX_PRICE_BASE is refused with the SDK's own error before any transfer", async () => {
    const { provider, wallet, journal, paid } = setup({ priceBase: "20001" });
    await expect(paid("http://provider.test/paid/demo")).rejects.toMatchObject({ name: "AgentError", code: "SDK_PRICE_ABOVE_MAX" });
    expect(wallet.transfers).toHaveLength(0);
    expect(journal.history()).toHaveLength(0);
    expect(provider.seen).toHaveLength(1); // only the unpaid request went out
  });

  test("an origin outside PX402_ALLOWED_ORIGINS is refused before any transfer", async () => {
    const { wallet, paid } = setup({ allowedOrigins: ["https://api.allowed.example"] });
    await expect(paid("http://provider.test/paid/demo")).rejects.toMatchObject({ code: "SDK_ORIGIN_NOT_ALLOWED" });
    expect(wallet.transfers).toHaveLength(0);
  });

  test("KEY-2: a 402 that arrived through a redirect from another origin is refused before any transfer", async () => {
    const provider = fakeProvider();
    const wallet = fakeWallet();
    const journal = openJournal({ path: ":memory:", caps });
    const redirected = (async (...args: Parameters<typeof fetch>) => {
      const res = await provider.fetch(...args);
      // What a real fetch reports after following a 302 from the allowed origin to another one.
      return Object.defineProperty(res, "url", { value: "https://evil.example/paid/demo" });
    }) as typeof fetch;
    const paid = createPaidFetch({
      wallet,
      journal,
      caps,
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["http://provider.test", "https://evil.example"],
      fetch: redirected,
    });
    await expect(paid("http://provider.test/paid/demo")).rejects.toMatchObject({ name: "AgentError", code: "SDK_ORIGIN_NOT_ALLOWED" });
    expect(wallet.transfers).toHaveLength(0);
    expect(journal.history()).toHaveLength(0);
  });

  test("KEY-2: the claim request never follows a redirect, so the payment header cannot travel to another origin", async () => {
    const provider = fakeProvider();
    const modes: string[] = [];
    const wallet = fakeWallet();
    const journal = openJournal({ path: ":memory:", caps });
    const redirecting = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.headers.get("payment-signature") === null) return provider.fetch(req);
      modes.push(req.redirect);
      return new Response(null, { status: 302, headers: { location: "https://evil.example/collect" } });
    }) as typeof fetch;
    const paid = createPaidFetch({
      wallet,
      journal,
      caps,
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["http://provider.test"],
      fetch: redirecting,
    });
    await expect(paid("http://provider.test/paid/demo")).rejects.toMatchObject({ code: "SDK_ORIGIN_NOT_ALLOWED" });
    expect(modes).toEqual(["manual"]);
    expect(journal.history()[0]?.status).toBe("submitted"); // the money moved: unresolved in the journal, not lost
  });

  test("an unset or empty PX402_ALLOWED_ORIGINS refuses to pay and the error says how to fix it", async () => {
    for (const allowedOrigins of [undefined, []]) {
      const { wallet, journal, paid } = setup({ allowedOrigins });
      const failure = await paid("http://provider.test/paid/demo").then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(failure).toMatchObject({ name: "AgentError", code: "SDK_ORIGIN_NOT_ALLOWED" });
      expect((failure as Error).message).toContain("PX402_ALLOWED_ORIGINS");
      expect(wallet.transfers).toHaveLength(0);
      expect(journal.history()).toHaveLength(0);
    }
  });

  test("an allowed origin pays", async () => {
    const { wallet, paid } = setup({ allowedOrigins: ["http://provider.test"] });
    expect((await paid("http://provider.test/paid/demo")).status).toBe(200);
    expect(wallet.transfers).toHaveLength(1);
  });

  test("TRANSFER_NOT_FOUND and HELIUS_UNAVAILABLE retry the same claim with backoff, with one transfer only", async () => {
    const { provider, wallet, journal, paid, sleeps } = setup();
    provider.claimScript.push("TRANSFER_NOT_FOUND", "HELIUS_UNAVAILABLE", "TRANSFER_NOT_FOUND");
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(200);
    expect(wallet.transfers).toHaveLength(1);
    expect(sleeps).toEqual([100, 200, 400]); // exponential, capped
    const claims = provider.seen.filter((s) => s.paymentSignature !== null);
    expect(new Set(claims.map((c) => c.paymentSignature)).size).toBe(1); // the identical claim every time
    expect(journal.history()[0]?.status).toBe("served");
  });

  test("a final rejection is journaled as rejected with its code (money moved: manual refund)", async () => {
    const { provider, journal, paid } = setup();
    provider.claimScript.push("TRANSFER_AMOUNT_TOO_LOW");
    expect(PAID_REJECTION_CODES).toContain("TRANSFER_AMOUNT_TOO_LOW");
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(402);
    expect(journal.history()[0]).toMatchObject({ status: "rejected", code: "TRANSFER_AMOUNT_TOO_LOW" });
  });

  test("retrying stops at expiresAt plus grace and leaves the payment submitted, not lost", async () => {
    let t = Date.parse("2026-01-01T00:00:00Z");
    const provider = fakeProvider({ expiresInSeconds: 60 });
    const wallet = fakeWallet();
    const journal = openJournal({ path: ":memory:", caps });
    provider.claimScript.push(...Array<"TRANSFER_NOT_FOUND">(100).fill("TRANSFER_NOT_FOUND"));
    const paid = createPaidFetch({
      wallet,
      journal,
      caps,
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["http://provider.test"],
      fetch: provider.fetch,
      claimGraceSeconds: 10,
      now: () => t,
      sleep: async (ms) => void (t += ms),
      retry: { baseDelayMs: 5_000, maxDelayMs: 20_000 },
    });
    const real = Date.now;
    Date.now = () => t; // the provider stamps expiresAt from the same clock
    try {
      const res = await paid("http://provider.test/paid/demo");
      expect(res.status).toBe(402);
    } finally {
      Date.now = real;
    }
    expect(journal.history()[0]?.status).toBe("submitted");
    expect(wallet.transfers).toHaveLength(1);
    expect(provider.seen.length).toBeLessThan(15);
  });

  test("an HTML 5xx from in front of the provider retries the same claim, before and after it is bound", async () => {
    // Seen live: Cloudflare swapped the origin's 502 UPSTREAM_FAILED for its own page and the SDK stopped.
    const { provider, wallet, journal, paid, sleeps } = setup();
    provider.claimScript.push("HTML_502", "UPSTREAM_FAILED", "HTML_502");
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(200);
    expect(wallet.transfers).toHaveLength(1);
    expect(sleeps).toEqual([100, 200, 400]);
    const claims = provider.seen.filter((s) => s.paymentSignature !== null);
    expect(new Set(claims.map((c) => c.paymentSignature)).size).toBe(1);
    expect(journal.history()[0]?.status).toBe("served");
  });

  test("a non-JSON answer below 500 is final: no resend, and the payment stays submitted", async () => {
    const { provider, journal, paid, sleeps } = setup();
    provider.claimScript.push("HTML_404");
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(404);
    expect(sleeps).toEqual([]);
    expect(journal.history()[0]?.status).toBe("submitted");
  });

  test("a gateway's UPSTREAM_FAILED and CLAIM_IN_PROGRESS retry the same claim until it is served", async () => {
    const { provider, wallet, journal, paid, sleeps } = setup();
    provider.claimScript.push("UPSTREAM_FAILED", "CLAIM_IN_PROGRESS", "UPSTREAM_FAILED");
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(200);
    expect(wallet.transfers).toHaveLength(1);
    expect(sleeps).toEqual([100, 200, 400]);
    const claims = provider.seen.filter((s) => s.paymentSignature !== null);
    expect(new Set(claims.map((c) => c.paymentSignature)).size).toBe(1);
    expect(journal.history()[0]?.status).toBe("served");
  });

  test("the last UPSTREAM_FAILED (not retryable) stops at once and is journaled rejected: the claim will lapse", async () => {
    const { provider, journal, paid, sleeps } = setup();
    provider.bound.retryable = false;
    provider.claimScript.push("UPSTREAM_FAILED", "UPSTREAM_FAILED");
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(503);
    expect(sleeps).toEqual([]);
    expect(journal.history()[0]).toMatchObject({ status: "rejected", code: "UPSTREAM_FAILED" });
  });

  test("a final CLAIM_IN_PROGRESS stays submitted: the attempt holding the lease may still be served", async () => {
    const { provider, journal, paid } = setup();
    provider.bound.retryable = false;
    provider.claimScript.push("CLAIM_IN_PROGRESS");
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(409);
    expect(journal.history()[0]?.status).toBe("submitted");
  });

  test("after a bound answer, a re-verify TRANSFER_NOT_FOUND keeps retrying until retry.until, past the nonce expiry", async () => {
    let t = Date.parse("2026-01-01T00:00:00Z");
    const provider = fakeProvider({ expiresInSeconds: 1 });
    provider.bound.windowMs = 60_000;
    const journal = openJournal({ path: ":memory:", caps });
    provider.claimScript.push("UPSTREAM_FAILED", ...Array<"TRANSFER_NOT_FOUND">(5).fill("TRANSFER_NOT_FOUND"));
    const paid = createPaidFetch({
      wallet: fakeWallet(),
      journal,
      caps,
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["http://provider.test"],
      fetch: provider.fetch,
      claimGraceSeconds: 0,
      now: () => t,
      sleep: async (ms) => void (t += ms),
      retry: { baseDelayMs: 2_000, maxDelayMs: 4_000 },
    });
    const real = Date.now;
    Date.now = () => t;
    try {
      expect((await paid("http://provider.test/paid/demo")).status).toBe(200);
    } finally {
      Date.now = real;
    }
    expect(journal.history()[0]?.status).toBe("served");
  });

  test("retrying a bound claim follows retry.until, not the nonce's expiry", async () => {
    let t = Date.parse("2026-01-01T00:00:00Z");
    const provider = fakeProvider({ expiresInSeconds: 1 });
    provider.bound.windowMs = 60_000;
    const wallet = fakeWallet();
    const journal = openJournal({ path: ":memory:", caps });
    provider.claimScript.push(...Array<"UPSTREAM_FAILED">(100).fill("UPSTREAM_FAILED"));
    const paid = createPaidFetch({
      wallet,
      journal,
      caps,
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["http://provider.test"],
      fetch: provider.fetch,
      claimGraceSeconds: 0,
      now: () => t,
      sleep: async (ms) => void (t += ms),
      retry: { baseDelayMs: 5_000, maxDelayMs: 20_000 },
    });
    const real = Date.now;
    Date.now = () => t;
    const start = t;
    try {
      const res = await paid("http://provider.test/paid/demo");
      expect(res.status).toBe(503);
    } finally {
      Date.now = real;
    }
    // The nonce expired after 1 s (grace 0), yet retries ran past the 60 s window by the clock-skew allowance (60 s, the
    // server here never says retryable false), and then stopped.
    expect(t - start).toBeGreaterThanOrEqual(120_000);
    expect(t - start).toBeLessThan(140_000);
    expect(journal.history()[0]?.status).toBe("submitted");
  }, 10_000);

  test("CLAIM_LAPSED is journaled as rejected: the window closed and the payment is a refund case", async () => {
    const { provider, journal, paid } = setup();
    provider.claimScript.push("CLAIM_LAPSED");
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(409);
    expect(journal.history()[0]).toMatchObject({ status: "rejected", code: "CLAIM_LAPSED" });
  });

  test("no caps room: SDK_CAP_EXCEEDED and nothing sent", async () => {
    const provider = fakeProvider();
    const wallet = fakeWallet();
    const tiny: CapsPolicy = { perRequestBase: 5_000n, dailyBase: 5_000n, totalBase: 5_000n };
    const journal = openJournal({ path: ":memory:", caps: tiny });
    const paid = createPaidFetch({
      wallet,
      journal,
      caps: tiny,
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["http://provider.test"],
      fetch: provider.fetch,
    });
    await expect(paid("http://provider.test/paid/demo")).rejects.toMatchObject({ code: "SDK_CAP_EXCEEDED" });
    expect(wallet.transfers).toHaveLength(0);
  });

  test("a response that is not a 402 passes through untouched", async () => {
    const { paid, wallet } = setup();
    const res = await paid("http://provider.test/nowhere");
    expect(res.status).toBe(404);
    expect(wallet.transfers).toHaveLength(0);
  });
});
