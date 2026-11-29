// A signer whose key lives elsewhere stands in for the key file. Every signature it returns is checked against
// its address, the derivation guard runs before it is asked, and a paid call completes through it.
import { describe, expect, test } from "bun:test";
import {
  blockhash,
  compileTransaction,
  createKeyPairFromPrivateKeyBytes,
  createSignerFromKeyPair,
  createTransactionMessage,
  generateKeyPairSigner,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionWithSigners,
  type Address,
  type KeyPairSigner,
  type TransactionPartialSigner,
} from "@solana/kit";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { ed25519DerivationMessage } from "@heliuslabs/spr/keypair";
import { claimMessageText, decodeBase58, PaymentSignatureSchema } from "@px402-tech/types";
import {
  createPaidFetch,
  createRemoteEd25519Identity,
  deriveAddresses,
  loadWalletConfig,
  openAgentWallet,
  openJournal,
  type AgentWallet,
  type CapsPolicy,
  type Ed25519Identity,
  type RemoteEd25519Signer,
} from "../src";
import { fakeProvider } from "./support/fake-provider";

const TEST_SEED = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 11) & 0xff);
const caps: CapsPolicy = { perRequestBase: 50_000n, dailyBase: 500_000n, totalBase: 5_000_000n };

/** No socket is opened by createSprClient; these hosts are never reached by the calls made here. */
const offline = loadWalletConfig({
  PX402_NETWORK: "devnet",
  PX402_HELIUS_RPC_URL: "http://127.0.0.1:1/",
  PX402_INDEXER_URL: "http://127.0.0.1:1/",
  PX402_PROVER_URL: "http://127.0.0.1:1/",
});

interface CountingRemote extends RemoteEd25519Signer {
  readonly calls: { bytes: number; transactions: number };
}

/** A remote signer over a local key pair; `signWith` lets a test make it answer with another key. */
function remoteOf(kp: KeyPairSigner, signWith: KeyPairSigner = kp): CountingRemote {
  const calls = { bytes: 0, transactions: 0 };
  const transactionSigner: TransactionPartialSigner = {
    address: kp.address,
    async signTransactions(txs) {
      calls.transactions++;
      // Whatever key really signs, the remote claims it is the agent's address (a misconfigured or hostile remote).
      return Promise.all(txs.map(async (tx) => ({ [kp.address]: await rawSign(signWith, tx.messageBytes) }) as never));
    },
  };
  return {
    calls,
    address: kp.address,
    transactionSigner,
    async signBytes(message) {
      calls.bytes++;
      return new Uint8Array(await signBytes(signWith.keyPair.privateKey, message));
    },
  };
}

const rawSign = async (kp: KeyPairSigner, bytes: ArrayLike<number>) => signBytes(kp.keyPair.privateKey, new Uint8Array(bytes));

const seedSigner = async (): Promise<KeyPairSigner> =>
  createSignerFromKeyPair(await createKeyPairFromPrivateKeyBytes(new Uint8Array(TEST_SEED)));

const verify = async (address: string, signature: Uint8Array, message: Uint8Array): Promise<boolean> => {
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(decodeBase58(address) ?? []), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, Uint8Array.from(signature), Uint8Array.from(message));
};

const unsignedTransaction = (feePayer: Address) =>
  compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(feePayer, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n },
          m,
        ),
    ),
  );

describe("createRemoteEd25519Identity", () => {
  test("signs and verifies raw messages and the derivation message against the address", async () => {
    const kp = await generateKeyPairSigner();
    const id = await createRemoteEd25519Identity(remoteOf(kp));
    const message = new TextEncoder().encode("x402-private/claim/v1|nonce|sig|demo|10000");
    expect(await verify(kp.address, await id.signExternal(message), message)).toBe(true);
    const derivation = Uint8Array.from(ed25519DerivationMessage(id.publicKey as never) as Uint8Array);
    expect(await verify(kp.address, await id.signDerivation(), derivation)).toBe(true);
  });

  test("a derivation input is refused before the remote is asked", async () => {
    const remote = remoteOf(await generateKeyPairSigner());
    const id = await createRemoteEd25519Identity(remote);
    const envelope = ed25519DerivationMessage(id.publicKey as never);
    for (const message of [envelope, new TextEncoder().encode("TSPP/derive/anything")]) {
      await expect(id.signExternal(message)).rejects.toMatchObject({ code: "SDK_DERIVATION_INPUT_REFUSED" });
    }
    expect(remote.calls.bytes).toBe(0);
  });

  test("a remote that signs with another key fails as SDK_SIGNATURE_INVALID on every path", async () => {
    const kp = await generateKeyPairSigner();
    const id = await createRemoteEd25519Identity(remoteOf(kp, await generateKeyPairSigner()));
    await expect(id.signExternal(new TextEncoder().encode("hello"))).rejects.toMatchObject({ code: "SDK_SIGNATURE_INVALID" });
    await expect(id.signDerivation()).rejects.toMatchObject({ code: "SDK_SIGNATURE_INVALID" });
    await expect(signTransactionWithSigners([id.signer], unsignedTransaction(kp.address))).rejects.toMatchObject({
      code: "SDK_SIGNATURE_INVALID",
    });
    // And no wallet opens on it: the derivation signature is checked before any key is made.
    await expect(openAgentWallet({ config: offline, identity: id })).rejects.toMatchObject({ code: "SDK_SIGNATURE_INVALID" });
  });

  test("a transaction signature verifies, and only the agent's own entry comes back", async () => {
    const kp = await generateKeyPairSigner();
    const other = await generateKeyPairSigner();
    const remote = remoteOf(kp);
    const generous: RemoteEd25519Signer = {
      ...remote,
      transactionSigner: {
        address: kp.address,
        async signTransactions(txs, config) {
          const own = await remote.transactionSigner.signTransactions(txs, config);
          return Promise.all(
            own.map(async (d, i) => ({ ...d, [other.address]: await rawSign(other, txs[i]?.messageBytes ?? new Uint8Array()) }) as never),
          );
        },
      },
    };
    const id = await createRemoteEd25519Identity(generous);
    const tx = unsignedTransaction(kp.address);
    const [dictionary] = await id.signer.signTransactions([tx as never]);
    expect(Object.keys(dictionary ?? {})).toEqual([kp.address]);
    const signed = await signTransactionWithSigners([id.signer], tx);
    expect(
      await verify(kp.address, decodeBase58(getSignatureFromTransaction(signed)) ?? new Uint8Array(), new Uint8Array(tx.messageBytes)),
    ).toBe(true);
  });

  test("a transaction signer for another address, or an address that is not one, is a config error", async () => {
    const kp = await generateKeyPairSigner();
    const other = await generateKeyPairSigner();
    await expect(createRemoteEd25519Identity({ ...remoteOf(kp), transactionSigner: other })).rejects.toMatchObject({
      code: "SDK_CONFIG_INVALID",
    });
    await expect(createRemoteEd25519Identity({ ...remoteOf(kp), address: "not-an-address" as Address })).rejects.toMatchObject({
      code: "SDK_CONFIG_INVALID",
    });
  });
});

describe("openAgentWallet with an identity", () => {
  test("reads no key file and gives the same addresses as the seed itself (S1 determinism)", async () => {
    const remote = remoteOf(await seedSigner());
    const wallet = await openAgentWallet({ config: offline, identity: await createRemoteEd25519Identity(remote) });
    try {
      const local = await deriveAddresses(new Uint8Array(TEST_SEED));
      expect(wallet.address()).toBe(local.address);
      expect(wallet.shieldedAddress()).toBe(local.shieldedAddress);
      expect(remote.calls.bytes).toBe(1); // the one derivation signature
    } finally {
      wallet.close();
    }
  });

  test("withdraw refuses a bad target or amount before touching the network", async () => {
    const wallet = await openAgentWallet({ config: offline, identity: await createRemoteEd25519Identity(remoteOf(await seedSigner())) });
    try {
      await expect(wallet.withdraw("not an address", 1n)).rejects.toMatchObject({ code: "SDK_CONFIG_INVALID" });
      await expect(wallet.withdraw(wallet.address(), 0n)).rejects.toMatchObject({ code: "SDK_INVALID_AMOUNT" });
    } finally {
      wallet.close();
    }
  });
});

/**
 * A wallet whose transfers are signed by the identity's transaction signer, as the real wallet's submit does, but sent
 * nowhere: enough to show the paid call needs nothing but the remote signer.
 */
function remoteBackedWallet(id: Ed25519Identity): AgentWallet & { sent: string[] } {
  const sent: string[] = [];
  const unused = async (): Promise<never> => {
    throw new Error("not used here");
  };
  return {
    sent,
    address: () => id.address,
    shieldedAddress: () => "shielded",
    balance: unused,
    deposit: unused,
    split: unused,
    merge: unused,
    withdraw: unused,
    history: unused,
    async privateTransfer(_recipient, _amountBase, opts) {
      const signed = await signTransactionWithSigners([id.signer], unsignedTransaction(id.address));
      const signature = getSignatureFromTransaction(signed);
      if (opts?.onSigned !== undefined) await opts.onSigned(signature);
      sent.push(signature);
      return { signature };
    },
    signExternalMessage: (message) => id.signExternal(message),
    close: () => undefined,
  };
}

describe("a paid call through a remote signer", () => {
  test("402, transfer signed remotely, claim with a sender proof that verifies for the agent, 200", async () => {
    const kp = await generateKeyPairSigner();
    const remote = remoteOf(kp);
    const wallet = remoteBackedWallet(await createRemoteEd25519Identity(remote));
    const provider = fakeProvider();
    const journal = openJournal({ path: ":memory:", caps });
    const paid = createPaidFetch({
      wallet,
      journal,
      caps,
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["http://provider.test"],
      fetch: provider.fetch,
    });
    const res = await paid("http://provider.test/paid/demo");
    expect(res.status).toBe(200);
    expect(wallet.sent).toHaveLength(1);
    expect(remote.calls).toEqual({ bytes: 1, transactions: 1 }); // one transaction, one proof
    expect(journal.history()[0]).toMatchObject({ status: "served", signature: wallet.sent[0] });

    const claim = provider.seen.find((s) => s.paymentSignature !== null)?.paymentSignature ?? "";
    const payload = PaymentSignatureSchema.parse(decodePaymentSignatureHeader(claim)).payload;
    const message = new TextEncoder().encode(
      claimMessageText({ nonce: payload.nonce, txSignature: payload.signature, routeId: "demo", amountBase: "10000" }),
    );
    expect(await verify(kp.address, decodeBase58(payload.senderProof ?? "") ?? new Uint8Array(), message)).toBe(true);
  });
});
