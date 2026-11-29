// file: packages/types/src/x402.ts
import { z } from "zod";
import {
  BaseUnitsStringSchema,
  BindingModeSchema,
  Ed25519SignatureSchema,
  IsoDateTimeSchema,
  NonceSchema,
  RouteIdSchema,
  ShieldedAddressSchema,
  SolanaAddressSchema,
  TxSignatureSchema,
  X402NetworkSchema,
} from "./common";
import { ErrorDetailSchema } from "./errors";

export const X402_VERSION = 2 as const;
export const PRIVATE_TRANSFER_SCHEME = "private-transfer" as const;
export const CLAIM_DOMAIN = "x402-private/claim/v1" as const;
export const MEMO_PREFIX = "x402-private/v1:" as const;

export const PrivateTransferExtraSchema = z
  .strictObject({
    nonce: NonceSchema,
    issuedAt: IsoDateTimeSchema,
    expiresAt: IsoDateTimeSchema,
    routeId: RouteIdSchema,
    receiverShieldedAddress: ShieldedAddressSchema,
    ringsProgramId: SolanaAddressSchema,
    bindingMode: BindingModeSchema,
    claimDomain: z.literal(CLAIM_DOMAIN),
    /** Only in amount_tag mode: the exact tagged amount the agent must pay (equals accepts[0].amount). */
    taggedAmount: BaseUnitsStringSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if ((v.bindingMode === "amount_tag") !== (v.taggedAmount !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["taggedAmount"], message: "taggedAmount is required exactly in amount_tag mode" });
    }
  });

export const PrivateTransferRequirementsSchema = z.strictObject({
  scheme: z.literal(PRIVATE_TRANSFER_SCHEME),
  network: X402NetworkSchema,
  amount: BaseUnitsStringSchema, // route price (tagged in amount_tag mode)
  asset: SolanaAddressSchema, // USDC mint
  payTo: SolanaAddressSchema, // the provider's active receiver wallet
  maxTimeoutSeconds: z.number().int().positive(), // the route's nonce TTL
  extra: PrivateTransferExtraSchema,
});
export type PrivateTransferRequirements = z.infer<typeof PrivateTransferRequirementsSchema>;

export const ResourceInfoSchema = z.strictObject({
  url: z.url(), // https://${X402_HOSTNAME}/paid/demo
  description: z.string(),
  mimeType: z.string(),
});

/** Decoded PAYMENT-REQUIRED header. */
export const PaymentRequiredSchema = z.strictObject({
  x402Version: z.literal(X402_VERSION),
  error: z.string().exactOptional(),
  resource: ResourceInfoSchema,
  accepts: z.tuple([PrivateTransferRequirementsSchema]),
});
export type PaymentRequired402 = z.infer<typeof PaymentRequiredSchema>;

/** JSON body of a 402: empty on a first challenge, the error detail after a failed claim. */
export const PaymentRequiredBodySchema = z.strictObject({ error: ErrorDetailSchema.optional() });

export const PrivateTransferPayloadSchema = z.strictObject({
  nonce: NonceSchema,
  signature: TxSignatureSchema,
  senderProof: Ed25519SignatureSchema.optional(), // required in sender_proof and memo_and_sender_proof
  bindingMode: BindingModeSchema,
});
export type PrivateTransferPayload = z.infer<typeof PrivateTransferPayloadSchema>;

/** Decoded PAYMENT-SIGNATURE header. `accepted` must equal the issued accept entry. */
export const PaymentSignatureSchema = z.strictObject({
  x402Version: z.literal(X402_VERSION),
  resource: ResourceInfoSchema.exactOptional(),
  accepted: PrivateTransferRequirementsSchema,
  payload: PrivateTransferPayloadSchema,
  extensions: z.record(z.string(), z.unknown()).exactOptional(),
});
export type PaymentSignature = z.infer<typeof PaymentSignatureSchema>;

/** Decoded PAYMENT-RESPONSE header. `payer` is omitted on purpose. */
export const PaymentResponseSchema = z.strictObject({
  success: z.literal(true),
  transaction: TxSignatureSchema,
  network: X402NetworkSchema,
  amount: BaseUnitsStringSchema,
});
export type PaymentResponse = z.infer<typeof PaymentResponseSchema>;
