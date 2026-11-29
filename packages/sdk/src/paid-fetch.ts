// file: packages/sdk/src/paid-fetch.ts
// createPaidFetch: wrapFetchWithPayment with the private-transfer scheme and explicit spend controls
// (without `allowedAssets` it throws before the scheme is called). Each paid call gets its own x402Client so the
// scheme is bound to that request's origin and ULID. Claim retry, the fixed user agent and the journal outcome live here,
// and so does the limit on payments in flight at once.
import { x402Client } from "@x402/core/client";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { PAID_REJECTION_CODES, type ErrorCode } from "@px402-tech/types";
import { USDC_MINT } from "./config";
import type { CapsPolicy } from "./caps";
import { AgentError } from "./errors";
import type { JournalHandle } from "./journal";
import { assertExactOriginKeys } from "./origin-match";
import { createPrivateTransferScheme, x402NetworkOf } from "./scheme";
import { ulid } from "./ulid";
import type { AgentWallet } from "./wallet";

export interface PaidFetchOptions {
  readonly wallet: AgentWallet;
  readonly journal: JournalHandle;
  readonly caps: CapsPolicy;
  readonly network: "devnet" | "mainnet";
  readonly maxPriceBase: bigint;
  readonly allowedOrigins?: readonly string[] | undefined;
  /** Fixed generic user agent (PX402_USER_AGENT); the provider learns nothing from it. */
  readonly userAgent?: string;
  readonly fetch?: typeof fetch;
  /** Claim retry runs until the nonce's expiresAt plus this many seconds (the server's grace, default 120). */
  readonly claimGraceSeconds?: number;
  readonly retry?: { readonly baseDelayMs: number; readonly maxDelayMs: number };
  readonly now?: () => number;
  /** Waits between claim retries; `signal` is this call's signal, so a real sleep can end early when it aborts. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Stops the call: before the reservation and before the transfer (the scheme), and between claim retries, which then
   * end and leave the payment `submitted`. It never interrupts between signing and the send.
   */
  readonly signal?: AbortSignal;
  /**
   * false: no request of this call follows a redirect, so a 3xx comes back as it is (hosted pay leaves from px402's
   * own address and must not be steered elsewhere). Default true for unpaid requests; a claim never follows one.
   */
  readonly followRedirects?: boolean;
  /**
   * How many payments of this paid fetch may build and send a transfer at once (default 4); the rest wait their turn.
   * One wallet's transfers queue behind each other anyway (UTXO selection is serial, the hosted prover measured about
   * 1.3 transfers a second), so starting all of them only makes every call slow: we measured p50 20.9 s for 20 at once
   * against 4.0 s for one. A slot is held from the reservation until the transfer is sent, not during claim retries.
   */
  readonly maxInFlightPayments?: number;
}

export const DEFAULT_MAX_IN_FLIGHT_PAYMENTS = 4;

/** At most `max` holders at once; the rest wait in arrival order, and an abort takes a waiter out of the line. */
function createSlots(max: number) {
  let free = max;
  const waiting: (() => void)[] = [];
  return {
    async acquire(signal?: AbortSignal): Promise<void> {
      signal?.throwIfAborted();
      if (free > 0) {
        free--;
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const grant = (): void => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = (): void => {
          waiting.splice(waiting.indexOf(grant), 1);
          reject(signal?.reason);
        };
        waiting.push(grant);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    /** Hands the slot straight to the next waiter, so a new call cannot jump the line. */
    release(): void {
      const next = waiting.shift();
      if (next === undefined) free++;
      else next();
    },
  };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The provider answered "not visible yet" for a payment that is real: keep claiming with the same signature. */
const RETRYABLE: ReadonlySet<string> = new Set<ErrorCode>(["TRANSFER_NOT_FOUND", "HELIUS_UNAVAILABLE"]);
/**
 * The payment is bound to its nonce at a gateway provider, but the upstream failed or another attempt is running:
 * resend the same signature until the server's `retry.until`, not the nonce's expiry.
 */
const BOUND_RETRYABLE: ReadonlySet<string> = new Set<ErrorCode>(["UPSTREAM_FAILED", "CLAIM_IN_PROGRESS"]);
/** How far the agent's clock may run ahead of the server's before a bound claim's retries stop on the local clock alone. */
const BOUND_CLOCK_SKEW_MS = 60_000;
/**
 * Verification said no for good, or a gateway claim's retry window closed (CLAIM_LAPSED); the money moved, so the
 * journal keeps `rejected` for manual refund (Q5).
 */
const FINAL_REJECTIONS: ReadonlySet<string> = new Set<string>([
  ...PAID_REJECTION_CODES,
  "TRANSFER_TOO_OLD",
  "CLAIM_BINDING_MISSING",
  "CLAIM_LAPSED",
]);

interface ErrorInfo {
  readonly code: string | undefined;
  readonly retryable: boolean;
  /** The bound claim's retry window end (ms), when the server sent one. */
  readonly retryUntil: number | undefined;
}

async function errorInfoOf(res: Response): Promise<ErrorInfo> {
  try {
    const body = (await res.clone().json()) as { error?: { code?: unknown; retryable?: unknown }; retry?: { until?: unknown } };
    const until = typeof body.retry?.until === "string" ? Date.parse(body.retry.until) : Number.NaN;
    return {
      code: typeof body.error?.code === "string" ? body.error.code : undefined,
      retryable: body.error?.retryable === true,
      retryUntil: Number.isFinite(until) ? until : undefined,
    };
  } catch {
    return { code: undefined, retryable: false, retryUntil: undefined };
  }
}

type FetchInput = Parameters<typeof fetch>[0];
/** `Request` has separate string and Request overloads in the Bun typings, so a union input needs this. */
const toRequest = (input: FetchInput, init?: Parameters<typeof fetch>[1]): Request =>
  input instanceof Request ? new Request(input, init) : new Request(String(input), init);

export function createPaidFetch(opts: PaidFetchOptions): typeof fetch {
  const base = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? abortableSleep;
  const signal = opts.signal;
  // perOriginDailyBase is looked up by exact origin: refuse a wildcard key here rather than let it cap nothing.
  assertExactOriginKeys(Object.keys(opts.caps.perOriginDailyBase ?? {}));
  const grace = (opts.claimGraceSeconds ?? 120) * 1000;
  const backoff = opts.retry ?? { baseDelayMs: 500, maxDelayMs: 5000 };
  const maxInFlight = opts.maxInFlightPayments ?? DEFAULT_MAX_IN_FLIGHT_PAYMENTS;
  if (!Number.isInteger(maxInFlight) || maxInFlight < 1)
    throw new AgentError("SDK_CONFIG_INVALID", "maxInFlightPayments must be a whole number of at least 1");
  const slots = createSlots(maxInFlight);

  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    signal?.throwIfAborted();
    const asked = toRequest(input, init);
    const template = opts.followRedirects === false ? new Request(asked, { redirect: "manual" }) : asked;
    const retryTemplate = template.clone(); // a body can be read once; the retries need their own copy
    const origin = new URL(template.url).origin;
    const traceId = ulid();
    let sentSignature: string | undefined;
    // Where the latest response really came from. Redirects are followed for unpaid requests, so a 402 can arrive from
    // another origin than the one asked; the scheme compares this with `origin` before any transfer (KEY-2).
    let responseOrigin = origin;

    // Innermost fetch: the fixed user agent, our ULID as x-request-id, and a copy of the claim header we sent.
    const instrumented = (async (i: Parameters<typeof fetch>[0], ii?: Parameters<typeof fetch>[1]) => {
      const built = toRequest(i, ii);
      const claim = built.headers.get("payment-signature");
      // A request that carries the payment-signature never follows a redirect: the header would travel to the Location.
      const req = claim === null ? built : new Request(built, { redirect: "manual" });
      req.headers.set("user-agent", opts.userAgent ?? "px402");
      req.headers.set("x-request-id", traceId);
      if (claim !== null) sentSignature = claim;
      const res = await base(req);
      // Synthetic responses (in-process providers) carry an empty url: only a real final URL can disagree.
      if (res.url !== "") responseOrigin = new URL(res.url).origin;
      if (claim !== null && res.status >= 300 && res.status < 400) {
        throw new AgentError("SDK_ORIGIN_NOT_ALLOWED", "the provider answered a payment request with a redirect; it is not followed");
      }
      return res;
    }) as typeof fetch;

    // @x402/core rethrows a scheme failure as a plain Error("Failed to create payment payload: ...") without the
    // original as `cause`, which would turn SDK_PRICE_ABOVE_MAX into an anonymous error. Remember what the scheme threw.
    let schemeError: unknown;
    const inner = createPrivateTransferScheme(opts.wallet, opts.journal, opts.caps, {
      origin,
      traceId,
      network: opts.network,
      maxPriceBase: opts.maxPriceBase,
      // An unset list must not mean "any origin": a hostile 402 from a link would then spend the private balance.
      allowedOrigins: opts.allowedOrigins ?? [],
      responseOrigin: () => responseOrigin,
      ...(signal === undefined ? {} : { signal }),
    });
    const client = new x402Client();
    client.register(x402NetworkOf(opts.network), {
      scheme: inner.scheme,
      async createPaymentPayload(...args) {
        try {
          await slots.acquire(signal);
        } catch (e) {
          schemeError = e;
          throw e;
        }
        try {
          return await inner.createPaymentPayload(...args);
        } catch (e) {
          schemeError = e;
          throw e;
        } finally {
          slots.release();
        }
      },
    });
    client.setSpendControls({ allowedAssets: [{ network: x402NetworkOf(opts.network), asset: USDC_MINT[opts.network] }] });

    let res: Response;
    try {
      res = await wrapFetchWithPayment(instrumented, client)(template);
    } catch (e) {
      throw schemeError ?? e;
    }
    if (sentSignature === undefined) return res; // free route, or no payment was needed

    const payload = decodePaymentSignatureHeader(sentSignature);
    const nonce = (payload.payload as { nonce?: unknown }).nonce;
    const expiresAt = Date.parse(String((payload.accepted.extra as { expiresAt?: unknown } | undefined)?.expiresAt ?? ""));
    const deadline = Number.isFinite(expiresAt) ? expiresAt + grace : now() + grace;

    // Claim retry: the transfer is real but the provider cannot see it yet (or Helius is down), or a gateway provider's
    // upstream failed after the payment was bound. Same signature, backoff.
    // Once a gateway answer says the payment is bound, its retry window replaces the nonce deadline for every later
    // answer too: a re-verify can still see TRANSFER_NOT_FOUND or HELIUS_UNAVAILABLE after the nonce itself expired.
    let boundUntil: number | undefined;
    for (let attempt = 0; ; attempt++) {
      if (res.ok) break;
      const info = await errorInfoOf(res);
      if (info.code === undefined) {
        // A 5xx without px402's JSON came from something in front of the API: a Cloudflare error page (its own 52x, or
        // its swap for an origin 502 or 504) or the proxy while the API restarts. The payment is real and may be bound,
        // so resend the same signature until the deadline; a resend never pays twice. Anything else is final.
        if (res.status < 500) break;
      } else if (BOUND_RETRYABLE.has(info.code)) {
        // The last attempt the server allows answers retryable false: stop rather than spend one that would be refused.
        if (!info.retryable || info.retryUntil === undefined) break;
        boundUntil = info.retryUntil;
      } else if (!RETRYABLE.has(info.code)) break;
      // retry.until is on the server's clock: allow for skew, and let the server's retryable flag end a bound claim.
      if (now() >= (boundUntil === undefined ? deadline : boundUntil + BOUND_CLOCK_SKEW_MS)) break;
      await sleep(Math.min(backoff.baseDelayMs * 2 ** attempt, backoff.maxDelayMs), signal);
      // Aborted (a revoked hosted agent, for one): stop claiming. The payment stays `submitted`, unresolved, not lost.
      if (signal?.aborted === true) break;
      const headers: Record<string, string> = { ...Object.fromEntries(retryTemplate.headers), "payment-signature": sentSignature };
      res = await instrumented(new Request(retryTemplate.clone() as never, { headers }));
    }

    if (typeof nonce === "string") {
      if (res.ok) await opts.journal.markClaimed(nonce, "served");
      else {
        const info = await errorInfoOf(res);
        const code = info.code;
        // The last UPSTREAM_FAILED (no attempt left, or the window closed) is certain to lapse: a refund case like
        // CLAIM_LAPSED. A final CLAIM_IN_PROGRESS is not: the attempt holding the lease may still be served.
        const lapses = code === "UPSTREAM_FAILED" && !info.retryable;
        if (code !== undefined && (FINAL_REJECTIONS.has(code) || lapses)) await opts.journal.markClaimed(nonce, "rejected", code);
        // Anything else (expired, replay answer, still unseen at the deadline) leaves `submitted`: unresolved, not lost.
      }
    }
    return res;
  }) as typeof fetch;
}
