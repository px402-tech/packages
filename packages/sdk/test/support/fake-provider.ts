// A minimal x402 provider speaking the private-transfer scheme, reached in-process (no socket).
import { Hono } from "hono";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { CLAIM_DOMAIN, PRIVATE_TRANSFER_SCHEME, SOLANA_DEVNET, PaymentSignatureSchema, type ErrorCode } from "@px402-tech/types";
import { USDC_MINT } from "../../src/config";

export interface SeenRequest {
  readonly userAgent: string | null;
  readonly requestId: string | null;
  readonly paymentSignature: string | null;
}

export function fakeProvider(opts: { priceBase?: string; expiresInSeconds?: number } = {}) {
  const seen: SeenRequest[] = [];
  /**
   * Error codes to answer with, in order, for claims; empty means serve. HTML_502 and HTML_404 stand for a page from
   * something in front of the provider (a Cloudflare error page), with no px402 JSON body.
   */
  const claimScript: (ErrorCode | "HTML_502" | "HTML_404")[] = [];
  /** What a bound-claim answer (UPSTREAM_FAILED, CLAIM_IN_PROGRESS) says about its retry window. */
  const bound: { windowMs: number; retryable: boolean; untilMs?: number } = { windowMs: 300_000, retryable: true };
  let nonceCounter = 0;
  let current = "";
  const app = new Hono();

  const challenge = (c: import("hono").Context, error?: ErrorCode) => {
    if (error === undefined || current === "") current = `${String(++nonceCounter).padStart(43, "N")}`;
    const now = Date.now();
    const required = {
      x402Version: 2,
      resource: { url: "http://provider.test/paid/demo", description: "demo", mimeType: "application/json" },
      accepts: [
        {
          scheme: PRIVATE_TRANSFER_SCHEME,
          network: SOLANA_DEVNET,
          amount: opts.priceBase ?? "10000",
          asset: USDC_MINT.devnet,
          payTo: "CLyq6eUoZ5G2a7Be8X1fuoad7MN8y1JAr7PHvbxZo5XF",
          maxTimeoutSeconds: opts.expiresInSeconds ?? 300,
          extra: {
            nonce: current,
            issuedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + (opts.expiresInSeconds ?? 300) * 1000).toISOString(),
            routeId: "demo",
            receiverShieldedAddress:
              "r8AvGJ821tgHJUfz33oEZU5Dw9bvQMzLYrGSXqMKRi8cuY6zph6JQPT5M5z2WENb2HcNE6GZVzKsbrMxi5d5R73cZQQTutwVeWJY9Ef2p6vLv5iE8bHP6GLr12pZmT8DMUeo24",
            ringsProgramId: "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
            bindingMode: "sender_proof",
            claimDomain: CLAIM_DOMAIN,
          },
        },
      ],
    };
    return c.json(error === undefined ? {} : { error: { code: error, message: error, traceId: "x", retryable: true } }, 402, {
      "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required as never),
    });
  };

  app.get("/paid/demo", (c) => {
    const header = c.req.header("payment-signature") ?? null;
    seen.push({ userAgent: c.req.header("user-agent") ?? null, requestId: c.req.header("x-request-id") ?? null, paymentSignature: header });
    if (header === null) return challenge(c);
    const decoded = PaymentSignatureSchema.parse(decodePaymentSignatureHeader(header));
    const next = claimScript.shift();
    if (next === "HTML_502" || next === "HTML_404")
      return c.html("<html><title>Bad gateway</title></html>", next === "HTML_502" ? 502 : 404);
    if (next === "HELIUS_UNAVAILABLE") return c.json({ error: { code: next, message: next, traceId: "x", retryable: true } }, 503);
    // A gateway provider's answers once the payment is bound to the nonce.
    if (next === "UPSTREAM_FAILED" || next === "CLAIM_IN_PROGRESS") {
      // The window is fixed by the first bound answer, as the server fixes retry_until at the first claim.
      bound.untilMs ??= Date.now() + bound.windowMs;
      const retry = { until: new Date(bound.untilMs).toISOString(), attempt: 1, maxAttempts: 5 };
      const error = { code: next, message: next, traceId: "x", retryable: bound.retryable };
      return c.json({ error, retry }, next === "UPSTREAM_FAILED" ? 503 : 409);
    }
    if (next === "CLAIM_LAPSED") return c.json({ error: { code: next, message: next, traceId: "x", retryable: false } }, 409);
    if (next !== undefined) return challenge(c, next);
    return c.json({ ok: true }, 200, {
      "PAYMENT-RESPONSE": encodePaymentResponseHeader({
        success: true,
        transaction: decoded.payload.signature,
        network: SOLANA_DEVNET,
        amount: decoded.accepted.amount,
      }),
    });
  });

  const fetchImpl = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    Promise.resolve(app.request(input instanceof Request ? input : String(input), init))) as typeof fetch;
  return { fetch: fetchImpl, seen, claimScript, bound };
}
