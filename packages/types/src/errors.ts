// file: packages/types/src/errors.ts
import { z } from "zod";
import { UlidSchema } from "./common";

/**
 * No 502 or 504: the origin sits behind Cloudflare, which replaces an origin 502 or 504 with its own HTML error page,
 * so the error code and `retry.until` never reach the agent. 503 and 500 pass through unchanged.
 */
export type HttpErrorStatus = 400 | 401 | 402 | 403 | 404 | 409 | 413 | 429 | 500 | 503;

interface ErrorSpec {
  readonly status: HttpErrorStatus;
  readonly retryable: boolean;
  readonly message: string;
}

export const ERROR_CATALOG = {
  VALIDATION_FAILED: { status: 400, retryable: false, message: "Request failed validation" },
  PAYMENT_HEADER_INVALID: {
    status: 400,
    retryable: false,
    message: "PAYMENT-SIGNATURE is not decodable or has the wrong scheme or network",
  },
  PAYMENT_REQUIRED: { status: 402, retryable: true, message: "Payment required; challenge issued" },
  NONCE_UNKNOWN: { status: 402, retryable: true, message: "Payment challenge not found" },
  NONCE_EXPIRED: { status: 402, retryable: true, message: "Payment challenge expired" },
  NONCE_ALREADY_USED: { status: 409, retryable: false, message: "Payment challenge already used" },
  NONCE_ROUTE_MISMATCH: { status: 402, retryable: true, message: "Payment challenge was issued for another route" },
  TRANSFER_NOT_FOUND: { status: 402, retryable: true, message: "Transfer not found or not confirmed yet" },
  TRANSFER_NOT_TO_RECEIVER: { status: 402, retryable: false, message: "Transfer has no output for this receiver" },
  TRANSFER_AMOUNT_TOO_LOW: { status: 402, retryable: false, message: "Transfer amount is below the price" },
  TRANSFER_WRONG_ASSET: { status: 402, retryable: false, message: "Transfer asset is not the required asset" },
  TRANSFER_TOO_OLD: { status: 402, retryable: false, message: "Transfer is older than the payment challenge" },
  TRANSFER_ALREADY_CLAIMED: { status: 409, retryable: false, message: "Transfer already claimed for another challenge" },
  CLAIM_BINDING_MISSING: { status: 402, retryable: false, message: "Claim is missing the required binding" },
  CLAIM_SENDER_PROOF_INVALID: { status: 402, retryable: false, message: "Sender proof does not verify" },
  CLAIM_MEMO_MISMATCH: { status: 402, retryable: false, message: "Transfer memo does not match the challenge" },
  HELIUS_UNAVAILABLE: { status: 503, retryable: true, message: "Upstream read failed or throttled" },
  HANDLER_FAILED: { status: 500, retryable: true, message: "Paid handler failed; retry with the same payment" },
  RATE_LIMITED: { status: 429, retryable: true, message: "Too many requests" },
  UNAUTHORIZED: { status: 401, retryable: false, message: "Missing or invalid owner token" },
  INTERNAL_AUTH_REQUIRED: { status: 404, retryable: false, message: "Not found" },
  INTERNAL_AUTH_INVALID: { status: 404, retryable: false, message: "Not found" },
  TRACE_NOT_FOUND: { status: 404, retryable: false, message: "Trace not found" },
  ROUTE_NOT_FOUND: { status: 404, retryable: false, message: "No paid route here" },
  INVALID_CURSOR: { status: 400, retryable: false, message: "Invalid cursor" },
  DECRYPTION_FAILED: { status: 503, retryable: true, message: "On-demand decryption failed" },
  RECEIVER_KEY_UNAVAILABLE: { status: 503, retryable: false, message: "Receiver key unavailable" },
  SETTLE_IN_PROGRESS: { status: 409, retryable: true, message: "Settle already running" },
  // Gateway: a paid call forwarded to the provider's own API.
  CLAIM_IN_PROGRESS: { status: 409, retryable: true, message: "Another attempt for this payment is running; retry shortly" },
  CLAIM_LAPSED: { status: 409, retryable: false, message: "The retry window for this payment has closed; it is a refund case" },
  UPSTREAM_FAILED: { status: 503, retryable: true, message: "The provider did not answer; retry with the same payment" },
  REQUEST_TOO_LARGE: { status: 413, retryable: false, message: "Request body too large" },
  // Provider platform. No 403 here: a resource outside the caller's orgs answers NOT_FOUND, so ids leak nothing.
  // The hosted wallet has the other 403s, only after the ownership check passed, so they leak nothing either.
  // PLATFORM_NOT_INVITED: first POST /platform/me without a redeemable code, and the public join pre-check.
  PLATFORM_AUTH_REQUIRED: { status: 401, retryable: false, message: "Missing or invalid Turnkey proof" },
  NOT_FOUND: { status: 404, retryable: false, message: "Not found" },
  ALREADY_EXISTS: { status: 409, retryable: false, message: "Already exists" },
  STATE_CONFLICT: { status: 409, retryable: false, message: "Not allowed in the current state" },
  DNS_CHECK_FAILED: { status: 409, retryable: true, message: "The TXT record was not found on every resolver" },
  DNS_UNAVAILABLE: { status: 503, retryable: true, message: "DNS lookup failed; try again" },
  INTERNAL: { status: 500, retryable: true, message: "Internal error" },
  // Hosted wallet, under /platform/wallet.
  WALLET_FRESH_LOGIN_REQUIRED: { status: 403, retryable: false, message: "Log in again: this action needs a fresh Turnkey login" },
  WALLET_PROVIDER_NOT_ALLOWED: { status: 403, retryable: false, message: "This agent may not pay that provider" },
  WALLET_AGENT_LIMIT: { status: 409, retryable: false, message: "Hosted agent limit reached" },
  WALLET_AGENT_ADDRESS_TAKEN: { status: 409, retryable: false, message: "Another active hosted agent uses this address" },
  WALLET_AGENT_NOT_PENDING: { status: 409, retryable: false, message: "The agent is not waiting for activation" },
  WALLET_AGENT_REVOKED: { status: 409, retryable: false, message: "The agent is revoked" },
  WALLET_AGENT_NOT_ACTIVE: { status: 409, retryable: false, message: "The agent is not active" },
  WALLET_ACTIVATION_FAILED: { status: 409, retryable: false, message: "The Turnkey delegation does not match what px402 requires" },
  WALLET_ROUTE_NOT_PAYABLE: { status: 409, retryable: false, message: "That route cannot be paid right now" },
  WALLET_CAP_EXCEEDED: { status: 409, retryable: false, message: "The payment would pass one of the agent's caps" },
  WALLET_PRICE_ABOVE_MAX: { status: 409, retryable: false, message: "The route price is above maxPriceBase" },
  WALLET_NOTHING_TO_WITHDRAW: { status: 409, retryable: false, message: "The agent holds nothing to withdraw" },
  WALLET_WITHDRAW_ADDRESS_UNSET: { status: 409, retryable: false, message: "Set a withdraw address first" },
  WALLET_WITHDRAW_PARTIAL: { status: 409, retryable: true, message: "Part of the balance moved; withdraw again for the rest" },
  WALLET_AGENT_BUSY: { status: 409, retryable: true, message: "The agent is busy; retry shortly" },
  WALLET_SIGNING_DENIED: { status: 409, retryable: false, message: "Turnkey denied the signature" },
  WALLET_PAY_URL_INVALID: { status: 400, retryable: false, message: "The URL must be https with no credentials or custom port" },
  WALLET_WITHDRAW_ADDRESS_INVALID: { status: 400, retryable: false, message: "The address cannot receive a withdrawal" },
  WALLET_WITHDRAW_ADDRESS_PROOF_INVALID: {
    status: 400,
    retryable: false,
    message: "The signature does not prove control of the address; get a new challenge and sign again",
  },
  WALLET_SIGNATURE_QUOTA_EXHAUSTED: { status: 429, retryable: false, message: "Your monthly hosted signature quota is used up" },
  // Covers the service's own monthly budget and a quota refusal from the signer provider, whose reset date is not known,
  // so the message promises none.
  WALLET_SIGNATURE_BUDGET_EXHAUSTED: {
    status: 503,
    retryable: false,
    message: "Hosted signing is paused: a service-wide signing limit has been reached",
  },
  WALLET_TURNKEY_BUSY: { status: 503, retryable: true, message: "The signer is busy; retry shortly" },
  WALLET_SIGNER_UNAVAILABLE: { status: 503, retryable: true, message: "The signer could not be reached" },
  WALLET_PAY_FAILED: { status: 500, retryable: false, message: "The payment failed" },
  WALLET_MANDATE_INVALID: { status: 400, retryable: false, message: "The mandate signature or fields are not valid" },
  WALLET_MANDATE_MISSING: { status: 409, retryable: false, message: "This agent has no live mandate; sign one before paying" },
  WALLET_MANDATE_EXPIRED: { status: 409, retryable: false, message: "The mandate has expired; sign a new one" },
  WALLET_EXPORT_INVALID: { status: 400, retryable: false, message: "The export authorization is not valid" },
  WALLET_NOT_ENCLAVE: { status: 409, retryable: false, message: "That action is only for a sealed agent" },
  // MCP connector. MCP_GRANT_REVOKED reaches only the edge Worker, which answers the client with OAuth
  // invalid_token or invalid_grant; the other two are tool errors.
  MCP_GRANT_REVOKED: { status: 401, retryable: false, message: "This connection was signed out; connect again" },
  MCP_CAPS_NOT_LOWER: { status: 409, retryable: false, message: "Caps can only be lowered here; raise them in the dashboard" },
  MCP_AGENT_AMBIGUOUS: { status: 400, retryable: false, message: "More than one agent has that label; use the agent id" },
  PLATFORM_NOT_INVITED: { status: 403, retryable: false, message: "Joining px402 needs an unused invite code" },
  // Access limits (0009), set by the operator in Postgres. Blocked answers only an authenticated caller about its own
  // account, so it leaks nothing; /me still answers so the app can say why.
  PLATFORM_ACCOUNT_BLOCKED: { status: 403, retryable: false, message: "This account is blocked; contact px402 to restore it" },
  PLATFORM_DOMAIN_LIMIT: { status: 409, retryable: false, message: "Domain limit reached for this organization" },
  PLATFORM_INVITE_LIMIT: { status: 409, retryable: false, message: "You have made all the invite codes you may" },
} as const satisfies Record<string, ErrorSpec>;

export type ErrorCode = keyof typeof ERROR_CATALOG;
export const ERROR_CODES = Object.keys(ERROR_CATALOG) as [ErrorCode, ...ErrorCode[]];
export const ErrorCodeSchema = z.enum(ERROR_CODES);

/** Codes that mean "money may have moved but the call was not served": surfaced for manual refund. */
export const PAID_REJECTION_CODES = [
  "TRANSFER_NOT_TO_RECEIVER",
  "TRANSFER_AMOUNT_TOO_LOW",
  "TRANSFER_WRONG_ASSET",
  "CLAIM_SENDER_PROOF_INVALID",
  "CLAIM_MEMO_MISMATCH",
] as const satisfies readonly ErrorCode[];

export const ErrorDetailSchema = z.strictObject({
  code: ErrorCodeSchema,
  message: z.string(),
  traceId: UlidSchema,
  retryable: z.boolean(),
});
export const ErrorBodySchema = z.strictObject({ error: ErrorDetailSchema });
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

/**
 * Every answer about a payment that is already bound to its nonce (status claimed) carries this, so the payer keeps
 * retrying with the same PAYMENT-SIGNATURE until `until` instead of paying again.
 */
export const ClaimRetrySchema = z.strictObject({
  until: z.iso.datetime({ offset: true }),
  attempt: z.number().int().min(0).max(5),
  maxAttempts: z.literal(5),
});
export type ClaimRetry = z.infer<typeof ClaimRetrySchema>;
export const BoundClaimErrorBodySchema = z.strictObject({ error: ErrorDetailSchema, retry: ClaimRetrySchema });
export type BoundClaimErrorBody = z.infer<typeof BoundClaimErrorBodySchema>;

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: HttpErrorStatus;
  readonly retryable: boolean;
  readonly safeMessage: string;

  constructor(code: ErrorCode, opts: { safeMessage?: string; cause?: unknown } = {}) {
    const spec: ErrorSpec = ERROR_CATALOG[code];
    super(opts.safeMessage ?? spec.message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "AppError";
    this.code = code;
    this.httpStatus = spec.status;
    this.retryable = spec.retryable;
    this.safeMessage = opts.safeMessage ?? spec.message;
  }

  toBody(traceId: string): ErrorBody {
    return { error: { code: this.code, message: this.safeMessage, traceId, retryable: this.retryable } };
  }
}

/** Agent SDK local error codes (never sent to a provider). */
export const SdkErrorCodeSchema = z.enum([
  "SDK_CAP_EXCEEDED",
  "SDK_PRICE_ABOVE_MAX",
  "SDK_ORIGIN_NOT_ALLOWED",
  "SDK_INSUFFICIENT_PRIVATE_BALANCE",
  "SDK_TOO_MANY_INPUTS", // mapped from the Rings SDK's WALLET_TOO_MANY_INPUTS ("merge first")
  "SDK_RECIPIENT_NOT_REGISTERED", // mapped from WALLET_RECIPIENT_NOT_REGISTERED
  "SDK_JOURNAL_DUPLICATE",
]);
export type SdkErrorCode = z.infer<typeof SdkErrorCodeSchema>;
