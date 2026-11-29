// createPaidFetch controls added for hosted pay: the abort signal, never following redirects, and
// wildcard allowed origins reaching the scheme.
import { describe, expect, test } from "bun:test";
import { createPaidFetch, openJournal, type CapsPolicy } from "../src";
import { fakeProvider } from "./support/fake-provider";
import { fakeWallet } from "./support/fake-wallet";

const caps: CapsPolicy = { perRequestBase: 50_000n, dailyBase: 500_000n, totalBase: 5_000_000n };

const make = (o: {
  fetch: typeof fetch;
  allowedOrigins?: string[];
  signal?: AbortSignal;
  followRedirects?: boolean;
  sleep?: () => Promise<void>;
  maxInFlightPayments?: number;
}) => {
  const wallet = fakeWallet();
  const journal = openJournal({ path: ":memory:", caps });
  const paid = createPaidFetch({
    wallet,
    journal,
    caps,
    network: "devnet",
    maxPriceBase: 20_000n,
    allowedOrigins: o.allowedOrigins ?? ["http://provider.test"],
    fetch: o.fetch,
    sleep: o.sleep ?? (async () => undefined),
    retry: { baseDelayMs: 1, maxDelayMs: 1 },
    ...(o.signal === undefined ? {} : { signal: o.signal }),
    ...(o.followRedirects === undefined ? {} : { followRedirects: o.followRedirects }),
    ...(o.maxInFlightPayments === undefined ? {} : { maxInFlightPayments: o.maxInFlightPayments }),
  });
  return { wallet, journal, paid };
};

describe("signal", () => {
  test("aborted before the call: no request goes out", async () => {
    const provider = fakeProvider();
    const c = new AbortController();
    c.abort();
    const { wallet, paid } = make({ fetch: provider.fetch, signal: c.signal });
    await expect(paid("http://provider.test/paid/demo")).rejects.toBeDefined();
    expect(provider.seen).toHaveLength(0);
    expect(wallet.transfers).toHaveLength(0);
  });

  test("aborted during claim retries: retrying stops and the payment stays submitted", async () => {
    const provider = fakeProvider();
    provider.claimScript.push(...Array<"TRANSFER_NOT_FOUND">(20).fill("TRANSFER_NOT_FOUND"));
    const c = new AbortController();
    let slept = 0;
    const { wallet, journal, paid } = make({
      fetch: provider.fetch,
      signal: c.signal,
      sleep: async () => {
        if (++slept === 2) c.abort();
      },
    });
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(402);
    expect(wallet.transfers).toHaveLength(1);
    expect(provider.seen.filter((s) => s.paymentSignature !== null)).toHaveLength(2); // the first claim and one retry
    expect(journal.history()[0]?.status).toBe("submitted");
  });

  test("the default sleep ends early when the signal aborts", async () => {
    const provider = fakeProvider();
    provider.claimScript.push("TRANSFER_NOT_FOUND");
    const c = new AbortController();
    const wallet = fakeWallet();
    const journal = openJournal({ path: ":memory:", caps });
    const paid = createPaidFetch({
      wallet,
      journal,
      caps,
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["http://provider.test"],
      fetch: provider.fetch,
      retry: { baseDelayMs: 60_000, maxDelayMs: 60_000 },
      signal: c.signal,
    });
    setTimeout(() => c.abort(), 20);
    const started = Date.now();
    await paid("http://provider.test/paid/demo");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(journal.history()[0]?.status).toBe("submitted");
  });
});

describe("followRedirects: false", () => {
  test("every request is manual and an unpaid 3xx comes back as it is, with nothing paid", async () => {
    const modes: string[] = [];
    const redirecting = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      modes.push(req.redirect);
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });
    }) as typeof fetch;
    const { wallet, journal, paid } = make({ fetch: redirecting, followRedirects: false });
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(302);
    expect(modes).toEqual(["manual"]);
    expect(wallet.transfers).toHaveLength(0);
    expect(journal.history()).toHaveLength(0);
  });

  test("a paid call still completes, and its retries stay manual", async () => {
    const provider = fakeProvider();
    provider.claimScript.push("TRANSFER_NOT_FOUND");
    const modes: string[] = [];
    const watching = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      modes.push(req.redirect);
      return provider.fetch(req);
    }) as typeof fetch;
    const { paid } = make({ fetch: watching, followRedirects: false });
    expect((await paid("http://provider.test/paid/demo")).status).toBe(200);
    expect(modes).toEqual(["manual", "manual", "manual"]);
  });
});

describe("wildcard allowed origins", () => {
  test("one label under the wildcard suffix is paid", async () => {
    const provider = fakeProvider();
    const { wallet, paid } = make({ fetch: provider.fetch, allowedOrigins: ["https://*.x402.px402.tech"] });
    expect((await paid("https://devnet.x402.px402.tech/paid/demo")).status).toBe(200);
    expect(wallet.transfers).toHaveLength(1);
  });

  test("two labels under it are refused before any transfer", async () => {
    const provider = fakeProvider();
    const { wallet, paid } = make({ fetch: provider.fetch, allowedOrigins: ["https://*.x402.px402.tech"] });
    await expect(paid("https://a.devnet.x402.px402.tech/paid/demo")).rejects.toMatchObject({ code: "SDK_ORIGIN_NOT_ALLOWED" });
    expect(wallet.transfers).toHaveLength(0);
  });
});

describe("payments in flight", () => {
  /** Holds every transfer after signing until `open()`, and records the most that were held at once. */
  const gated = (wallet: ReturnType<typeof fakeWallet>) => {
    const state = { inside: 0, most: 0, started: 0 };
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    wallet.afterSigned = async () => {
      state.started++;
      state.most = Math.max(state.most, ++state.inside);
      await gate;
      state.inside--;
    };
    return { state, open };
  };
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 50; i++) await Bun.sleep(0);
  };

  test("by default at most 4 transfers run at once; the other calls wait, then all are served", async () => {
    const { wallet, paid } = make({ fetch: fakeProvider().fetch });
    const { state, open } = gated(wallet);
    const calls = Array.from({ length: 10 }, () => paid("http://provider.test/paid/demo"));
    await settle();
    expect(state.started).toBe(4);
    open();
    const statuses = (await Promise.all(calls)).map((r) => r.status);
    expect(statuses).toEqual(Array<number>(10).fill(200));
    expect(state.most).toBe(4);
    expect(wallet.transfers).toHaveLength(10);
  });

  test("maxInFlightPayments changes the limit", async () => {
    const { wallet, paid } = make({ fetch: fakeProvider().fetch, maxInFlightPayments: 2 });
    const { state, open } = gated(wallet);
    const calls = Array.from({ length: 5 }, () => paid("http://provider.test/paid/demo"));
    await settle();
    expect(state.started).toBe(2);
    open();
    await Promise.all(calls);
    expect(state.most).toBe(2);
    expect(wallet.transfers).toHaveLength(5);
  });

  test("an abort while waiting for a slot reserves and sends nothing", async () => {
    const c = new AbortController();
    const { wallet, journal, paid } = make({ fetch: fakeProvider().fetch, maxInFlightPayments: 1, signal: c.signal });
    const { state, open } = gated(wallet);
    const first = paid("http://provider.test/paid/demo");
    const second = paid("http://provider.test/paid/demo");
    await settle();
    expect(state.started).toBe(1);
    c.abort();
    await expect(second).rejects.toBeDefined();
    open();
    expect((await first).status).toBe(200);
    expect(wallet.transfers).toHaveLength(1);
    // The waiter never reached the scheme, so the journal holds only the first call's payment.
    expect(journal.history()).toHaveLength(1);
  });

  test("a limit below 1 or not a whole number is refused up front", () => {
    for (const n of [0, -1, 1.5, Number.NaN])
      expect(() => make({ fetch: fakeProvider().fetch, maxInFlightPayments: n })).toThrow(/maxInFlightPayments/);
  });
});
