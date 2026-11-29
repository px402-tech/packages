// Shared wire fixtures for the contracts tests. Public values only.
import { encodeBase58 } from "../src/base58";

export const RECEIVER_WALLET = "CLyq6eUoZ5G2a7Be8X1fuoad7MN8y1JAr7PHvbxZo5XF";
export const AGENT_WALLET = "BTYdJAMwzkPSsrZ2oFmzVMsZnHnTTBUvz9FvmuPvNSXK".slice(0, 44);
export const USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
export const RINGS_PROGRAM = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";

/** A 99 byte value standing in for ShieldedAddress.toBytes(): deterministic, not a real key. */
export const SHIELDED_ADDRESS = encodeBase58(Uint8Array.from({ length: 99 }, (_, i) => (i * 7 + 3) & 0xff));
export const SHIELDED_ADDRESS_OTHER = encodeBase58(Uint8Array.from({ length: 99 }, (_, i) => (i * 11 + 5) & 0xff));
/** A devnet receiver's shielded address (134 characters). Public by design: a payment challenge carries it. */
export const RECEIVER_SHIELDED_REAL =
  "r8AvGJ821tgHJUfz33oEZU5Dw9bvQMzLYrGSXqMKRi8cuY6zph6JQPT5M5z2WENb2HcNE6GZVzKsbrMxi5d5R73cZQQTutwVeWJY9Ef2p6vLv5iE8bHP6GLr12pZmT8DMUeo24";

export const SIGNATURE = encodeBase58(Uint8Array.from({ length: 64 }, (_, i) => (i * 13 + 1) & 0xff));
export const PROOF = encodeBase58(Uint8Array.from({ length: 64 }, (_, i) => (i * 17 + 9) & 0xff));
export const NONCE = "A".repeat(43);
export const ULID_A = "01JD0000000000000000000000";
export const ULID_B = "01JD0000000000000000000001";
export const ULID_C = "01JD0000000000000000000002";
export const NOW = "2026-11-12T10:00:00.000Z";
export const LATER = "2026-11-12T10:05:00.000Z";
export const NETWORK = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" as const;

export const requirements = {
  scheme: "private-transfer",
  network: NETWORK,
  amount: "10000",
  asset: USDC_MINT,
  payTo: RECEIVER_WALLET,
  maxTimeoutSeconds: 300,
  extra: {
    nonce: NONCE,
    issuedAt: NOW,
    expiresAt: LATER,
    routeId: "demo",
    receiverShieldedAddress: SHIELDED_ADDRESS,
    ringsProgramId: RINGS_PROGRAM,
    bindingMode: "sender_proof",
    claimDomain: "x402-private/claim/v1",
  },
} as const;

export const resource = {
  url: "https://x402.example.com/paid/demo",
  description: "Sample paid response for the demo",
  mimeType: "application/json",
} as const;
