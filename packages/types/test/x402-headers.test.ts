import { describe, expect, test } from "bun:test";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { PaymentRequiredSchema, PaymentResponseSchema, PaymentSignatureSchema } from "../src";
import * as f from "./fixtures";

const required = { x402Version: 2, resource: f.resource, accepts: [f.requirements] } as const;
const signature = {
  x402Version: 2,
  accepted: f.requirements,
  payload: { nonce: f.NONCE, signature: f.SIGNATURE, senderProof: f.PROOF, bindingMode: "sender_proof" },
} as const;
const response = { success: true, transaction: f.SIGNATURE, network: f.NETWORK, amount: "10000" } as const;

describe("402 headers round trip through @x402/core/http", () => {
  test("PAYMENT-REQUIRED", () => {
    const parsed = PaymentRequiredSchema.parse(required);
    const header = encodePaymentRequiredHeader(parsed);
    const decoded = decodePaymentRequiredHeader(header);
    expect(PaymentRequiredSchema.parse(decoded)).toEqual(parsed);
  });
  test("PAYMENT-SIGNATURE", () => {
    const parsed = PaymentSignatureSchema.parse(signature);
    const decoded = decodePaymentSignatureHeader(encodePaymentSignatureHeader(parsed));
    expect(PaymentSignatureSchema.parse(decoded)).toEqual(parsed);
  });
  test("PAYMENT-RESPONSE keeps no payer field", () => {
    const parsed = PaymentResponseSchema.parse(response);
    const decoded = decodePaymentResponseHeader(encodePaymentResponseHeader(parsed));
    expect(PaymentResponseSchema.parse(decoded)).toEqual(parsed);
    expect("payer" in decoded).toBe(false);
  });
});
