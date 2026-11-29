import { generateKeyPairSync, createPublicKey, verify } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { ShieldedKeypair, SigningKey, initializePoseidon, type ProofService } from "@heliuslabs/spr";
import { ed25519DerivationMessage, isDerivationInput } from "@heliuslabs/spr/keypair";
import { encodeBase58 } from "@px402-tech/types";
import { createEd25519Identity, deriveAddresses, deriveAgentIdentity } from "../src/derive";
import { AgentError } from "../src/errors";

// A fixed test seed: the same bytes must always give the same keys.
const TEST_SEED = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 11) & 0xff);
const noProofs = {
  prove: async () => {
    throw new Error("no proving in unit tests");
  },
  proveMerge: async () => {
    throw new Error("no proving in unit tests");
  },
} as unknown as ProofService;

describe("derivation", () => {
  test("the same seed always gives the same Solana and shielded addresses", async () => {
    const a = await deriveAddresses(new Uint8Array(TEST_SEED));
    const b = await deriveAddresses(new Uint8Array(TEST_SEED));
    expect(a).toEqual(b);
    const c = await deriveAddresses(new Uint8Array(32).fill(9));
    expect(c.shieldedAddress).not.toBe(a.shieldedAddress);
  });

  test("seed-derived keys equal ShieldedKeypair.fromKeypair for the same seed", async () => {
    await initializePoseidon();
    const viaSigning = ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(new Uint8Array(TEST_SEED) as never)).shieldedAddress();
    const identity = await deriveAgentIdentity(new Uint8Array(TEST_SEED), noProofs);
    expect(encodeBase58(identity.keys.address().toBytes())).toBe(encodeBase58(viaSigning.toBytes()));
    expect(identity.keys.address().solanaAddress()).toBe(identity.address);
    identity.destroy();
  });

  test("the address is the Ed25519 public key of the seed", async () => {
    const id = await createEd25519Identity(new Uint8Array(TEST_SEED));
    expect(encodeBase58(id.publicKey)).toBe(id.address);
    expect(id.publicKey.length).toBe(32);
  });
});

describe("signing external messages", () => {
  test("a claim message is signed and verifies against the agent's public key", async () => {
    const id = await createEd25519Identity(new Uint8Array(TEST_SEED));
    const message = new TextEncoder().encode("x402-private/claim/v1|nonce|sig|demo|10000");
    const signature = await id.signExternal(message);
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), id.publicKey]);
    expect(verify(null, message, createPublicKey({ key: spki, format: "der", type: "spki" }), signature)).toBe(true);
  });

  test("any message where isDerivationInput is true is refused", async () => {
    const id = await createEd25519Identity(new Uint8Array(TEST_SEED));
    const envelope = ed25519DerivationMessage(id.publicKey as never);
    const raw = new TextEncoder().encode("TSPP/derive/v1");
    const prefixed = new TextEncoder().encode("TSPP/derive/anything else");
    for (const message of [envelope, raw, prefixed]) {
      expect(isDerivationInput(message)).toBe(true);
      await expect(id.signExternal(message)).rejects.toMatchObject({ code: "SDK_DERIVATION_INPUT_REFUSED" });
      await expect(id.signExternal(message)).rejects.toBeInstanceOf(AgentError);
    }
  });

  test("an unrelated key pair is not confused with the agent's (sanity)", async () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const other = encodeBase58(new Uint8Array(Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url")));
    expect(other).not.toBe((await createEd25519Identity(new Uint8Array(TEST_SEED))).address);
  });
});
