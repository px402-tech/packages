// file: packages/types/src/common.ts
import { z } from "zod";
import { decodeBase58 } from "./base58";

const B58 = "1-9A-HJ-NP-Za-km-z";

export const UlidSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, "expected a ULID");
export type Ulid = z.infer<typeof UlidSchema>;

/** Non-negative integer base units as a decimal string (USDC has 6 decimals). */
export const BaseUnitsStringSchema = z.string().regex(/^(0|[1-9][0-9]{0,38})$/, "expected integer base units");

/** Wire: decimal string. In process: bigint. */
export const BaseUnitsSchema = z.codec(BaseUnitsStringSchema, z.bigint().nonnegative(), {
  decode: (s) => BigInt(s),
  encode: (b) => b.toString(),
});
export type BaseUnits = z.infer<typeof BaseUnitsSchema>;

/** Solana slot. Wire: decimal string. In process: bigint. */
export const SlotSchema = z.codec(z.string().regex(/^(0|[1-9][0-9]{0,19})$/), z.bigint().nonnegative(), {
  decode: (s) => BigInt(s),
  encode: (b) => b.toString(),
});

export const IsoDateTimeSchema = z.iso.datetime({ offset: true });
export const IsoDateSchema = z.iso.date(); // UTC day, YYYY-MM-DD

export const SolanaAddressSchema = z.string().regex(new RegExp(`^[${B58}]{32,44}$`), "expected a base58 address");
export type SolanaAddress = z.infer<typeof SolanaAddressSchema>;

/** Branded so only privacy can mint it after format validation; safe to log (public on chain). */
export const TxSignatureSchema = z
  .string()
  .regex(new RegExp(`^[${B58}]{64,88}$`))
  .brand<"TxSignature">();
export type TxSignature = z.infer<typeof TxSignatureSchema>;

/** Ed25519 signature, base58. Never logged. */
export const Ed25519SignatureSchema = z.string().regex(new RegExp(`^[${B58}]{64,88}$`));

/** `ShieldedAddress.toBytes()` length (signing key 34, nullifier public key 32, viewing public key 33). */
export const SHIELDED_ADDRESS_BYTES = 99 as const;

/**
 * Rings shielded address. The SDK has no string form: the wire format is base58 of `toBytes()`,
 * 134 characters for the receiver, validated by decoding to exactly 99 bytes rather than by a length regex.
 * Never contains ":", so it fits the pairing string.
 */
export const ShieldedAddressSchema = z
  .string()
  .max(140)
  .refine((v) => decodeBase58(v)?.length === SHIELDED_ADDRESS_BYTES, "expected base58 of a 99 byte shielded address");
export type ShieldedAddressString = z.infer<typeof ShieldedAddressSchema>;

/** 32 random bytes, base64url without padding. */
export const NonceSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "expected a 32 byte base64url nonce");

export const RouteIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
export type RouteId = z.infer<typeof RouteIdSchema>;

export const HttpMethodSchema = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;

export const BindingModeSchema = z.enum(["sender_proof", "memo", "memo_and_sender_proof", "amount_tag"]);
export type BindingMode = z.infer<typeof BindingModeSchema>;

/**
 * issued -> claimed -> served | lapsed. A builtin claim is claimed and served in one transaction (a failed handler rolls
 * back to issued), so it is never seen claimed. A gateway claim stays claimed under a lease for up to its retry
 * window, until it is served or settle lapses it (a refund case).
 */
export const NonceStatusSchema = z.enum(["issued", "claimed", "served", "lapsed"]);
export type NonceStatus = z.infer<typeof NonceStatusSchema>;

/**
 * Fixed ids of the builtin demo provider and its route, which every px402 deployment has.
 */
export const PX402_OPERATOR_ORG_ID = "01JPX402000000000000000000";
export const DEMO_PROVIDER_ID = "01JPX402DEM000000000000000";
export const DEMO_PROVIDER_SLUG = "demo";
export const DEMO_ROUTE_ID = "demo--demo";

/** Registry asset symbol. The devnet asset is USDC, so there is no SOL entry. */
export const AssetSymbolSchema = z.enum(["USDC"]);
export type AssetSymbol = z.infer<typeof AssetSymbolSchema>;

export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" as const;
export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" as const;

/** CAIP-2 Solana network id; the type is assignable to the x402 `Network` template type. */
export const X402NetworkSchema = z.templateLiteral(["solana:", z.string().regex(new RegExp(`^[${B58}]{32}$`))]);
export type X402Network = z.infer<typeof X402NetworkSchema>;

export const TraceModuleSchema = z.enum(["payments", "privacy"]);
export type TraceModule = z.infer<typeof TraceModuleSchema>;

export const TraceEventKindSchema = z.enum([
  "challenge_issued",
  "claim_received",
  "verify_ok",
  "verify_rejected",
  "served",
  "handler_failed",
  "released",
  "settled",
  "upstream_failed",
  "lapsed",
]);
export type TraceEventKind = z.infer<typeof TraceEventKindSchema>;

/** Allow-listed trace payload: no amounts, addresses, or IPs. */
export const TraceEventDataSchema = z.strictObject({
  routeId: RouteIdSchema.optional(),
  bindingMode: BindingModeSchema.optional(),
  slot: z
    .string()
    .regex(/^[0-9]+$/)
    .optional(),
  /** Gateway attempt number (1 to 5) and why a forward did not serve; never a URL, host or upstream body. */
  attempt: z.number().int().min(1).max(5).optional(),
  upstreamStatus: z.number().int().min(100).max(599).optional(),
  reason: z.enum(["status", "timeout", "network", "refused", "too_large", "unauthorized", "aborted"]).optional(),
});
export type TraceEventData = z.infer<typeof TraceEventDataSchema>;
