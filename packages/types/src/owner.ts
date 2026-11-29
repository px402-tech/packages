// file: packages/types/src/owner.ts
import { z } from "zod";
import {
  BaseUnitsSchema,
  BindingModeSchema,
  HttpMethodSchema,
  IsoDateSchema,
  IsoDateTimeSchema,
  NonceStatusSchema,
  RouteIdSchema,
  SlotSchema,
  SolanaAddressSchema,
  TraceEventDataSchema,
  TraceEventKindSchema,
  TraceModuleSchema,
  TxSignatureSchema,
  UlidSchema,
  X402NetworkSchema,
} from "./common";

/** In-process only, owner timeline. Cache-Control: no-store; never persisted or logged. */
export const OwnerDecryptionSchema = z.strictObject({
  amountBase: BaseUnitsSchema,
  asset: SolanaAddressSchema,
  senderAddress: SolanaAddressSchema,
});
export type OwnerDecryption = z.infer<typeof OwnerDecryptionSchema>;

/** GET /x402/health */
export const HealthResponseSchema = z.strictObject({ ok: z.boolean(), db: z.boolean(), version: z.string() });
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** GET /x402/paid/demo (after payment) */
export const DemoPaidResponseSchema = z.strictObject({
  message: z.literal("paid response"),
  routeId: z.literal("demo--demo"),
  servedAt: IsoDateTimeSchema,
  traceId: UlidSchema,
});
export type DemoPaidResponse = z.infer<typeof DemoPaidResponseSchema>;

/** GET .../earnings?from&to&routeId&onchain under /platform/console/providers/:slug or /platform/providers/:providerId */
export const EarningsQuerySchema = z
  .strictObject({
    from: IsoDateSchema,
    to: IsoDateSchema,
    routeId: RouteIdSchema.optional(),
    onchain: z.stringbool().default(false),
  })
  .refine((q) => q.from <= q.to, { path: ["to"], message: "to must be on or after from" });
export type EarningsQuery = z.infer<typeof EarningsQuerySchema>;

export const EarningsDaySchema = z.strictObject({
  day: IsoDateSchema,
  routeId: RouteIdSchema,
  asset: SolanaAddressSchema,
  paidCount: z.number().int().nonnegative(),
  revenueBase: BaseUnitsSchema, // sum of route prices served, not decrypted amounts
  rejectedCount: z.number().int().nonnegative(),
});

export const EarningsResponseSchema = z.strictObject({
  days: z.array(EarningsDaySchema),
  totals: z.strictObject({
    paidCount: z.number().int().nonnegative(),
    revenueBase: BaseUnitsSchema,
    rejectedCount: z.number().int().nonnegative(),
  }),
  /** Present only with onchain=true: receiver-side decrypted total for the range, on demand, never stored. */
  onchain: z
    .strictObject({ asset: SolanaAddressSchema, totalBase: BaseUnitsSchema, outputCount: z.number().int().nonnegative() })
    .optional(),
});
export type EarningsResponse = z.infer<typeof EarningsResponseSchema>;

/** GET .../transactions?routeId&status&from&to&limit&cursor. limit is capped by TRANSACTIONS_PAGE_MAX at runtime. */
export const TransactionsQuerySchema = z.strictObject({
  routeId: RouteIdSchema.optional(),
  status: NonceStatusSchema.optional(),
  from: IsoDateTimeSchema.optional(),
  to: IsoDateTimeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(50),
  cursor: z.string().min(1).max(512).optional(), // HMAC-signed keyset cursor over (issued_at, id)
});
export type TransactionsQuery = z.infer<typeof TransactionsQuerySchema>;

export const TransactionItemSchema = z.strictObject({
  traceId: UlidSchema,
  routeId: RouteIdSchema,
  status: NonceStatusSchema,
  priceBase: BaseUnitsSchema,
  issuedAt: IsoDateTimeSchema,
  claimedAt: IsoDateTimeSchema.nullable(),
  servedAt: IsoDateTimeSchema.nullable(),
  signature: TxSignatureSchema.nullable(),
});

export const TransactionsResponseSchema = z.strictObject({
  items: z.array(TransactionItemSchema),
  nextCursor: z.string().nullable(),
});
export type TransactionsResponse = z.infer<typeof TransactionsResponseSchema>;

/** GET .../transactions/:traceId */
export const TraceIdParamSchema = z.strictObject({ traceId: UlidSchema });

export const TraceEventSchema = z.strictObject({
  id: UlidSchema,
  at: IsoDateTimeSchema,
  module: TraceModuleSchema,
  kind: TraceEventKindSchema,
  code: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  data: TraceEventDataSchema,
});
export type TraceEvent = z.infer<typeof TraceEventSchema>;

export const TimelineResponseSchema = z.strictObject({
  traceId: UlidSchema,
  nonce: z.strictObject({
    id: UlidSchema,
    routeId: RouteIdSchema,
    method: HttpMethodSchema,
    path: z.string(),
    priceBase: BaseUnitsSchema,
    asset: SolanaAddressSchema,
    network: X402NetworkSchema,
    payTo: SolanaAddressSchema,
    bindingMode: BindingModeSchema,
    status: NonceStatusSchema,
    issuedAt: IsoDateTimeSchema,
    expiresAt: IsoDateTimeSchema,
    claimedAt: IsoDateTimeSchema.nullable(),
    servedAt: IsoDateTimeSchema.nullable(),
  }),
  payment: z.strictObject({ signature: TxSignatureSchema, slot: SlotSchema, blockTime: IsoDateTimeSchema }).nullable(),
  events: z.array(TraceEventSchema),
  /** null when there is no payment yet. Never persisted; response sent with Cache-Control: no-store. */
  onDemand: z.union([OwnerDecryptionSchema, z.strictObject({ error: z.literal("DECRYPTION_FAILED") })]).nullable(),
});
export type TimelineResponse = z.infer<typeof TimelineResponseSchema>;
