// file: packages/sdk/src/derive.ts
// Key derivation: sign exactly ed25519DerivationMessage(publicKey) once, derive the Rings keys
// with LocalKeys.fromDerivationSeed, keep them in memory, zeroize on destroy. The signature lives in one local
// variable for the duration of one call and is never stored, logged or returned (except to the owner export, below).
import { LocalKeys, LocalShieldedKeys, initializePoseidon, type ProofService } from "@heliuslabs/spr";
import { ed25519DerivationMessage, isDerivationInput } from "@heliuslabs/spr/keypair";
import {
  createKeyPairFromPrivateKeyBytes,
  createSignerFromKeyPair,
  getAddressFromPublicKey,
  signBytes,
  type Address,
  type SignatureDictionary,
  type TransactionPartialSigner,
} from "@solana/kit";
import { decodeBase58, encodeBase58 } from "@px402-tech/types";
import { AgentError } from "./errors";

/** Re-exported so custody's remote signers apply the same guard as the SDK. */
export { isDerivationInput };

let poseidon: Promise<void> | undefined;
/** LocalKeys.fromDerivationSeed throws HasherFailure NotInitialized otherwise; createSprClient does it too. */
export function ensureSprReady(): Promise<void> {
  poseidon ??= withoutHasherInitWarning(initializePoseidon);
  return poseidon;
}

const HASHER_INIT_WARNING = "using deprecated parameters for the initialization function; pass a single object instead";

/**
 * spr loads @lightprotocol/hasher.rs with no options, and the hasher then passes its own wasm-bindgen init the old
 * positional argument, which prints HASHER_INIT_WARNING to stderr on every CLI run. spr gives a caller no way to pass
 * the new form, and the hasher is not an SDK dependency (test/boundary-rules.ts), so this drops exactly that one line
 * while the hasher loads and passes every other warning through. Callers load it here before createSprClient, which
 * would otherwise load it first.
 */
async function withoutHasherInitWarning(load: () => Promise<void>): Promise<void> {
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (args.length === 1 && args[0] === HASHER_INIT_WARNING) return;
    warn(...args);
  };
  try {
    await load();
  } finally {
    console.warn = warn;
  }
}

export interface Ed25519Identity {
  readonly address: Address;
  readonly publicKey: Uint8Array;
  /**
   * Signs transactions as the agent (fee payer and single signer, since the SDK never sets `owner`). A partial
   * signer, so a key held elsewhere (a delegated Turnkey key, say) can stand in for a local key pair.
   */
  readonly signer: TransactionPartialSigner;
  /** Signs `message`; refuses any derivation input. */
  signExternal(message: Uint8Array): Promise<Uint8Array>;
  /** The Rings derivation signature for this key. Callers keep it in memory only and zeroize it. */
  signDerivation(): Promise<Uint8Array>;
}

/** Wraps a 32 byte Ed25519 seed as a non-extractable key pair. The seed buffer is the caller's to zeroize. */
export async function createEd25519Identity(secretSeed: Uint8Array): Promise<Ed25519Identity> {
  const keyPair = await createKeyPairFromPrivateKeyBytes(secretSeed);
  const address = await getAddressFromPublicKey(keyPair.publicKey);
  const publicKey = decodeBase58(address);
  if (publicKey === null || publicKey.length !== 32) throw new AgentError("SDK_CONFIG_INVALID", "unexpected public key encoding");
  return {
    address,
    publicKey,
    signer: await createSignerFromKeyPair(keyPair),
    async signExternal(message) {
      // The claim message has its own domain, so it can never be a derivation request; this stops anything else that could be.
      if (isDerivationInput(message)) throw new AgentError("SDK_DERIVATION_INPUT_REFUSED", "refusing to sign a key derivation input");
      return new Uint8Array(await signBytes(keyPair.privateKey, message));
    },
    async signDerivation() {
      return new Uint8Array(await signBytes(keyPair.privateKey, ed25519DerivationMessage(publicKey as never)));
    },
  };
}

export interface AgentIdentity extends Ed25519Identity {
  readonly keys: LocalKeys;
  /** Zeroizes the Rings keys. The non-extractable Ed25519 key goes with the object's references. */
  destroy(): void;
}

/**
 * A signer whose key lives elsewhere (custody: Turnkey behind a delegated key). `transactionSigner` must sign as `address`;
 * `signBytes` signs raw bytes with the same key. Neither is trusted: createRemoteEd25519Identity checks every result.
 */
export interface RemoteEd25519Signer {
  readonly address: Address;
  readonly transactionSigner: TransactionPartialSigner;
  signBytes(message: Uint8Array): Promise<Uint8Array>;
}

const ed25519VerifyKey = (publicKey: Uint8Array): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", Uint8Array.from(publicKey), { name: "Ed25519" }, false, ["verify"]);

const verifies = async (key: CryptoKey, signature: Uint8Array, message: Uint8Array): Promise<boolean> =>
  signature.length === 64 && (await crypto.subtle.verify({ name: "Ed25519" }, key, Uint8Array.from(signature), Uint8Array.from(message)));

/**
 * Wraps a remote signer as an identity. The derivation guard runs here, before the remote is asked, so a compromised
 * caller cannot get a derivation signature through signExternal; and every signature the remote returns (raw bytes and
 * transactions) is verified against the address with WebCrypto Ed25519 (the owner.ts pattern), so a wrong account or
 * a broken remote fails as SDK_SIGNATURE_INVALID instead of producing keys or a transaction for another address.
 */
export async function createRemoteEd25519Identity(remote: RemoteEd25519Signer): Promise<Ed25519Identity> {
  const publicKey = decodeBase58(remote.address);
  if (publicKey === null || publicKey.length !== 32)
    throw new AgentError("SDK_CONFIG_INVALID", "the remote signer address is not a Solana address");
  if (remote.transactionSigner.address !== remote.address)
    throw new AgentError("SDK_CONFIG_INVALID", "the remote transaction signer signs for another address");
  const key = await ed25519VerifyKey(publicKey);
  const address = remote.address;

  const signVerified = async (message: Uint8Array, what: string): Promise<Uint8Array> => {
    const signature = await remote.signBytes(message);
    if (!(await verifies(key, signature, message))) {
      signature.fill(0);
      throw new AgentError("SDK_SIGNATURE_INVALID", `the remote ${what} signature does not verify for ${address}`);
    }
    return signature;
  };

  const signer: TransactionPartialSigner = {
    address,
    async signTransactions(transactions, config) {
      const dictionaries = await remote.transactionSigner.signTransactions(transactions, config);
      if (dictionaries.length !== transactions.length)
        throw new AgentError("SDK_SIGNATURE_INVALID", "the remote signer returned the wrong number of signatures");
      const checked: SignatureDictionary[] = [];
      for (const [i, tx] of transactions.entries()) {
        const signature = dictionaries[i]?.[address];
        if (signature === undefined || !(await verifies(key, signature, new Uint8Array(tx.messageBytes))))
          throw new AgentError("SDK_SIGNATURE_INVALID", `the remote transaction signature does not verify for ${address}`);
        // Only our own entry goes back: the remote may not add a signature for any other account.
        checked.push(Object.freeze({ [address]: signature }) as SignatureDictionary);
      }
      return Object.freeze(checked);
    },
  };

  return {
    address,
    publicKey,
    signer,
    async signExternal(message) {
      if (isDerivationInput(message)) throw new AgentError("SDK_DERIVATION_INPUT_REFUSED", "refusing to sign a key derivation input");
      return signVerified(message, "message");
    },
    signDerivation() {
      return signVerified(Uint8Array.from(ed25519DerivationMessage(publicKey as never) as Uint8Array), "derivation");
    },
  };
}

/** Derives the Rings keys from any identity (local seed or remote signer). The derivation signature never leaves this call. */
export async function deriveAgentIdentityFrom(identity: Ed25519Identity, proofs: ProofService): Promise<AgentIdentity> {
  await ensureSprReady();
  const derivationSeed = await identity.signDerivation();
  let keys: LocalKeys;
  try {
    keys = LocalKeys.fromDerivationSeed({ solanaPublicKey: identity.address, derivationSeed }, proofs);
  } finally {
    derivationSeed.fill(0);
  }
  return { ...identity, keys, destroy: () => keys.destroy() };
}

export async function deriveAgentIdentity(secretSeed: Uint8Array, proofs: ProofService): Promise<AgentIdentity> {
  await ensureSprReady();
  return deriveAgentIdentityFrom(await createEd25519Identity(secretSeed), proofs);
}

export interface Addresses {
  readonly address: Address;
  /** base58 of ShieldedAddress.toBytes(). */
  readonly shieldedAddress: string;
}

/** Public addresses without a Rings client: no network, no prover. The derivation signature stays inside this call. */
export async function deriveAddresses(secretSeed: Uint8Array): Promise<Addresses> {
  await ensureSprReady();
  const base = await createEd25519Identity(secretSeed);
  const derivationSeed = await base.signDerivation();
  try {
    const keys = LocalShieldedKeys.fromDerivationSeed({ solanaPublicKey: base.address, derivationSeed });
    return { address: base.address, shieldedAddress: encodeBase58(keys.address().toBytes()) };
  } finally {
    derivationSeed.fill(0);
  }
}
