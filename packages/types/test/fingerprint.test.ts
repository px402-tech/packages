import { describe, expect, test } from "bun:test";
import { FINGERPRINT_WORDS, FingerprintWordSchema, ShieldedAddressSchema, fingerprintOfBytes, type Fingerprint } from "../src";
import { decodeBase58, encodeBase58 } from "../src/base58";
import * as f from "./fixtures";

/** The bytes the old pairing fingerprint hashed (`<solanaAddress>:<shieldedAddress>`), kept so the pinned words stay valid. */
const addresses = (solana: string, shielded: string) => new TextEncoder().encode(`${solana}:${shielded}`);
const BASE = addresses(f.AGENT_WALLET, f.SHIELDED_ADDRESS);

describe("shielded address", () => {
  test("accepts the real 134 character receiver address", () => {
    expect(f.RECEIVER_SHIELDED_REAL).toHaveLength(134);
    expect(decodeBase58(f.RECEIVER_SHIELDED_REAL)).toHaveLength(99);
    expect(ShieldedAddressSchema.safeParse(f.RECEIVER_SHIELDED_REAL).success).toBe(true);
  });
  test("rejects 98 and 100 byte payloads, non-base58 text and the empty string", () => {
    expect(ShieldedAddressSchema.safeParse(encodeBase58(new Uint8Array(98).fill(7))).success).toBe(false);
    expect(ShieldedAddressSchema.safeParse(encodeBase58(new Uint8Array(100).fill(7))).success).toBe(false);
    expect(ShieldedAddressSchema.safeParse("0OIl".repeat(30)).success).toBe(false);
    expect(ShieldedAddressSchema.safeParse("").success).toBe(false);
  });
  test("base58 round trips including leading zero bytes", () => {
    const bytes = Uint8Array.from([0, 0, 1, 2, 255, 128, 0]);
    expect(decodeBase58(encodeBase58(bytes))).toEqual(bytes);
  });
});

describe("fingerprint", () => {
  test("word list is the 2048 word BIP-39 English list", () => {
    expect(FINGERPRINT_WORDS).toHaveLength(2048);
    expect(new Set(FINGERPRINT_WORDS).size).toBe(2048);
    expect(FINGERPRINT_WORDS[0]).toBe("abandon");
    expect(FINGERPRINT_WORDS[2047]).toBe("zoo");
    for (const w of FINGERPRINT_WORDS) expect(FingerprintWordSchema.safeParse(w).success).toBe(true);
  });

  test("shared fixture: the same words come out every time", async () => {
    const words = await fingerprintOfBytes(BASE);
    expect(words).toHaveLength(4);
    expect(await fingerprintOfBytes(BASE)).toEqual(words);
    expect(words).toEqual(FIXTURE_WORDS);
  });

  test("any change to the bytes changes the words", async () => {
    const base = await fingerprintOfBytes(BASE);
    expect(await fingerprintOfBytes(addresses(f.AGENT_WALLET, f.SHIELDED_ADDRESS_OTHER))).not.toEqual(base);
    expect(await fingerprintOfBytes(addresses(f.RECEIVER_WALLET, f.SHIELDED_ADDRESS))).not.toEqual(base);
  });
});

// Pinned and cross-checked with an independent Python implementation, so a change to the derivation (hash input, bit order, word list) is caught.
const FIXTURE_WORDS: Fingerprint = ["boat", "palace", "sibling", "camera"];
