// file: packages/types/src/fingerprint.ts
// Four-word fingerprints for the seed import ceremony: the CLI, the server and the console show them
// for the one-time import public key so the owner can compare. Browser safe: Web Crypto only, no Node imports.
import { z } from "zod";
import { FINGERPRINT_WORDS } from "./fingerprint-words";

export const FingerprintWordSchema = z.string().regex(/^[a-z]{3,8}$/);
export const FingerprintSchema = z.tuple([FingerprintWordSchema, FingerprintWordSchema, FingerprintWordSchema, FingerprintWordSchema]);
export type Fingerprint = z.infer<typeof FingerprintSchema>;

/**
 * SHA-256 over the bytes, first 44 bits as four 11-bit indexes into a 2048-word list shipped in contracts
 * (`FINGERPRINT_WORDS`, the BIP-39 English list, which fits FingerprintWordSchema), so every side computes identical
 * words from shared fixtures. The UI labels them "fingerprint", never "recovery words".
 */
export async function fingerprintOfBytes(bytes: Uint8Array<ArrayBuffer>): Promise<Fingerprint> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  // 44 bits: bytes 0 to 4 in full plus the top 4 bits of byte 5.
  let bits = 0n;
  for (let i = 0; i < 6; i++) bits = (bits << 8n) | BigInt(digest[i] ?? 0);
  bits >>= 4n;
  const word = (shift: bigint): string => {
    const w = FINGERPRINT_WORDS[Number((bits >> shift) & 0x7ffn)];
    if (w === undefined) throw new Error("fingerprint word list is incomplete");
    return w;
  };
  return [word(33n), word(22n), word(11n), word(0n)];
}
