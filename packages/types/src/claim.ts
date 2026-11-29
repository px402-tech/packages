// file: packages/types/src/claim.ts
import { z } from "zod";
import { BaseUnitsStringSchema, NonceSchema, RouteIdSchema, TxSignatureSchema } from "./common";
import { CLAIM_DOMAIN, MEMO_PREFIX } from "./x402";

export const ClaimMessageFieldsSchema = z.strictObject({
  nonce: NonceSchema,
  txSignature: TxSignatureSchema,
  routeId: RouteIdSchema,
  amountBase: BaseUnitsStringSchema,
});
export type ClaimMessageFields = z.infer<typeof ClaimMessageFieldsSchema>;

/** `x402-private/claim/v1|<nonce>|<txSignature>|<routeId>|<amountBase>` as UTF-8. Envelope per S3. */
export function claimMessageText(f: ClaimMessageFields): string {
  return [CLAIM_DOMAIN, f.nonce, f.txSignature, f.routeId, f.amountBase].join("|");
}

/** Memo content for binding modes memo and memo_and_sender_proof. */
export function memoText(nonce: string): string {
  return `${MEMO_PREFIX}${nonce}`;
}
