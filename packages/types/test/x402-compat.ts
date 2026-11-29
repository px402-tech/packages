// file: packages/types/test/x402-compat.ts
// Compile-time check that the contract stays assignable to @x402/core 2.30.0 types.
// Fields that are optional in @x402/core use .exactOptional() so this holds under exactOptionalPropertyTypes.
import type { PaymentPayload, PaymentRequired, SettleResponse } from "@x402/core/types";
import type { z } from "zod";
import type { PaymentRequiredSchema, PaymentResponseSchema, PaymentSignatureSchema } from "../src/x402";

type Assert<T extends true> = T;
type Extends<A, B> = [A] extends [B] ? true : false;

export type RequiredCompat = Assert<Extends<z.input<typeof PaymentRequiredSchema>, PaymentRequired>>;
export type SignatureCompat = Assert<Extends<z.input<typeof PaymentSignatureSchema>, PaymentPayload>>;
export type ResponseCompat = Assert<Extends<z.input<typeof PaymentResponseSchema>, SettleResponse>>;
