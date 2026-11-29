// file: packages/sdk/src/wallet.ts
// openAgentWallet. The agent talks to Helius with its own key: RPC with the Helius URL, the Rings
// indexer and prover at their own hosts. The SDK never sets `owner` on a transfer, so the agent key is the single public
// signer and fee payer.
import {
  ShieldedAddress,
  Wallet,
  buildDepositTransaction,
  buildMergeTransaction,
  buildSplitTransaction,
  buildTransferTransaction,
  buildWithdrawalTransaction,
  createSprClient,
  syncWallet,
} from "@heliuslabs/spr";
import { getAssociatedTokenAddress, getSplAssetRegistryAddress } from "@heliuslabs/spr/addresses";
import { SignedTeePolicy, type SprClient } from "@heliuslabs/spr/client";
import { decodeSplAssetRegistry } from "@heliuslabs/spr/interface";
import {
  address,
  getSignatureFromTransaction,
  isAddress,
  sendAndConfirmTransactionFactory,
  signTransactionWithSigners,
  type Address,
  type Transaction,
} from "@solana/kit";
import { decodeBase58, encodeBase58, type TxSignature } from "@px402-tech/types";
import { USDC_MINT, resolveEndpoints, type WalletConfig } from "./config";
import { deriveAgentIdentity, deriveAgentIdentityFrom, ensureSprReady, type AgentIdentity, type Ed25519Identity } from "./derive";
import { AgentError, mapSprError } from "./errors";
import { buildWhenFundsLand } from "./transfer-build";
import { readKeyFile } from "./store";

export type LocalPaymentStatus = "reserved" | "submitted" | "served" | "rejected" | "released";

export interface LocalPayment {
  readonly nonce: string;
  readonly origin: string;
  readonly routeId: string;
  readonly amountBase: bigint;
  readonly traceId: string;
  readonly status: LocalPaymentStatus;
  readonly signature: TxSignature | null;
  readonly code: string | null;
  readonly createdAt: Date;
}

export interface HistoryFilter {
  readonly origin?: string;
  readonly since?: Date;
  readonly status?: LocalPaymentStatus;
}

export interface AgentWallet {
  address(): string; // public Solana address
  shieldedAddress(): string; // public shielded address, base58 of toBytes()
  balance(asset?: string): Promise<{ privateBase: bigint; publicBase: bigint; syncedSlot: bigint }>;
  deposit(amountBase: bigint, opts?: { asset?: string }): Promise<{ signature: string }>; // public to private, visible on chain
  split(parts: number, opts?: { asset?: string }): Promise<{ signature: string }>; // for concurrency
  merge(opts?: { asset?: string }): Promise<{ signature: string }>;
  withdraw(to: string, amountBase: bigint, opts?: { asset?: string }): Promise<{ signature: string }>; // private to public, visible
  history(filter?: HistoryFilter): Promise<readonly LocalPayment[]>; // local journal plus chain sync
  /**
   * One private transfer to a shielded address, with `owner` never set so the agent key is the single
   * public signer and fee payer. `onSigned` runs with the transaction signature after signing and before the
   * send, so the journal knows the signature before anything can reach the chain (a crash resumes, never re-pays).
   */
  privateTransfer(
    recipientShieldedAddress: string,
    amountBase: bigint,
    opts?: {
      asset?: string;
      onSigned?: (signature: string) => void | Promise<void>;
      /** Stops the transfer before it is signed, including a wait for this wallet's own landing transfers. */
      signal?: AbortSignal;
      /** Runs in the same tick as the last abort check, just before signing: past it, the transfer may happen. */
      onSigning?: () => void;
    },
  ): Promise<{ signature: string }>;
  /** Signs an external message (the claim sender proof); refuses derivation inputs. */
  signExternalMessage(message: Uint8Array): Promise<Uint8Array>;
  close(): void; // zeroize keys
}

/**
 * Either the agent's own key file (CLI, demo agent), or an identity whose key lives elsewhere (custody's delegated
 * Turnkey signer). The identity branch reads no key file, so there is no stored address to compare with.
 */
export type OpenAgentWalletOptions =
  | { readonly config: WalletConfig; readonly passphrase: string }
  | { readonly config: WalletConfig; readonly identity: Ed25519Identity };

const notYet = (what: string): never => {
  throw new AgentError("SDK_NOT_IMPLEMENTED", `${what} is not implemented yet`);
};

export async function openAgentWallet(opts: OpenAgentWalletOptions): Promise<AgentWallet> {
  const { config } = opts;
  const endpoints = resolveEndpoints(config);
  const defaultMint = USDC_MINT[config.PX402_NETWORK];

  const newClient = async (): Promise<SprClient> => {
    // Before createSprClient, which loads the hasher itself: see ensureSprReady.
    await ensureSprReady();
    return createSprClient({
      solanaRpcUrl: endpoints.rpcUrl,
      solanaRpcSubscriptionsUrl: endpoints.wsUrl,
      indexerUrl: endpoints.indexerUrl,
      proverUrl: endpoints.proverUrl,
      proverTee: SignedTeePolicy.forNetwork(config.PX402_NETWORK),
      ...(config.PX402_HELIUS_API_KEY === undefined ? {} : { apiKey: config.PX402_HELIUS_API_KEY }),
    });
  };

  let client: SprClient;
  let identity: AgentIdentity;
  if ("identity" in opts) {
    client = await newClient();
    identity = await deriveAgentIdentityFrom(opts.identity, client.proofService);
  } else {
    const opened = readKeyFile({ home: config.PX402_HOME, profile: config.PX402_PROFILE, kind: "agent", passphrase: opts.passphrase });
    try {
      client = await newClient();
      identity = await deriveAgentIdentity(opened.secretSeed, client.proofService);
    } finally {
      // Also when client creation or derivation throws (RPC down, bad URL): a retrying agent must not leave a spend seed per failure.
      opened.secretSeed.fill(0);
    }
    if (identity.address !== opened.address) throw new AgentError("SDK_CONFIG_INVALID", "key file address does not match its key");
  }

  const shielded = identity.keys.address();
  const shieldedText = encodeBase58(shielded.toBytes());
  const wallet = new Wallet({ identity: shielded });
  let closed = false;
  const live = (): void => {
    if (closed) throw new AgentError("SDK_WALLET_CLOSED", "wallet is closed");
  };

  // One operation at a time per wallet: a sync racing a spend could pick UTXOs the other has reserved.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    live();
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run.catch((e: unknown) => {
      throw mapSprError(e);
    });
  };

  const mintOf = (asset: string | undefined): Address => address(asset ?? defaultMint);

  async function submit(
    tx: Transaction,
    onSigned?: (signature: string) => void | Promise<void>,
  ): Promise<{ signature: string; slot: bigint }> {
    const signed = await signTransactionWithSigners([identity.signer], tx);
    if (onSigned !== undefined) await onSigned(getSignatureFromTransaction(signed));
    const send = sendAndConfirmTransactionFactory({ rpc: client.solanaRpc, rpcSubscriptions: client.solanaRpcSubscriptions });
    await send(signed as never, { commitment: "confirmed" });
    const signature = getSignatureFromTransaction(signed);
    // confirmTransaction returns the landing slot, which the next sync waits for (requireSlot).
    const slot = await client.confirmTransaction(signature);
    return { signature, slot };
  }

  // A fresh wallet knows no assets, so its first sync fills the registry with getProgramAccounts over every Rings
  // asset. The Helius devnet RPC sometimes answers that with 3 of 438 registrations (2026-11-22), and the sync then
  // fails WALLET_UNRESOLVED_ASSET. The default mint's own registry account is one getAccountInfo and always complete;
  // with it in place the sync backfills only for a note in some other asset.
  let defaultAssetKnown = false;
  async function knowDefaultAsset(): Promise<void> {
    if (defaultAssetKnown) return;
    const mint = mintOf(undefined);
    const account = await client.solanaRpc
      .getAccountInfo(await getSplAssetRegistryAddress(mint), { encoding: "base64", commitment: "confirmed" })
      .send();
    // No account: the mint is not registered with Rings, so no note can be in it and there is nothing to add.
    if (account.value !== null) {
      const entry = decodeSplAssetRegistry(new Uint8Array(Buffer.from(account.value.data[0], "base64")));
      wallet.ensureAsset(entry.assetId, entry.mint);
    }
    defaultAssetKnown = true;
  }

  /** privateTransfer submissions not yet confirmed, each resolving to its landing slot (undefined when it failed). */
  const inFlight = new Set<Promise<bigint | undefined>>();
  /** The latest slot a privateTransfer of this wallet landed in; later builds sync at least that far. */
  let lastLandedSlot: bigint | undefined;

  /**
   * Unspent notes of `mint` the Rings selection could spend (its isPlainUtxo rule), held ones included: a shortfall
   * this covers is a hold by another transfer of this wallet, not a lack of funds.
   */
  const spendableTotal = (mint: Address): bigint =>
    wallet
      .utxos()
      .filter(
        (e) =>
          !e.spent &&
          e.utxo.asset === mint &&
          e.utxo.ringProgramId === undefined &&
          e.dataHash === undefined &&
          e.ringDataHash === undefined &&
          e.utxo.data.isEmpty(),
      )
      .reduce((sum, e) => sum + e.utxo.amount, 0n);

  const sync = async (requireSlot?: bigint): Promise<unknown> => {
    await knowDefaultAsset();
    return syncWallet({ client, wallet, keys: identity.keys, ...(requireSlot === undefined ? {} : { config: { requireSlot } }) });
  };

  /** wallet.balance throws for a mint the wallet's registry has never seen; that means zero. */
  const privateBalance = (mint: Address): bigint => {
    try {
      return wallet.balance(mint).amount;
    } catch {
      return 0n;
    }
  };

  return {
    address: () => identity.address,
    shieldedAddress: () => shieldedText,

    balance: (asset) =>
      serial(async () => {
        const mint = mintOf(asset);
        // The chain slot before the sync is a lower bound of what the sync saw, so it is honest to call it "synced".
        const syncedSlot = await client.getSlot();
        await sync();
        let publicBase = 0n;
        try {
          const ata = await getAssociatedTokenAddress(identity.address, mint);
          const r = await client.solanaRpc.getTokenAccountBalance(ata).send();
          publicBase = BigInt(r.value.amount);
        } catch {
          publicBase = 0n; // no token account yet
        }
        return { privateBase: privateBalance(mint), publicBase, syncedSlot };
      }),

    deposit: (amountBase, o) =>
      serial(async () => {
        if (amountBase <= 0n) throw new AgentError("SDK_INVALID_AMOUNT", "deposit amount must be positive");
        const mint = mintOf(o?.asset);
        const ata = await getAssociatedTokenAddress(identity.address, mint);
        // The deposit is public (amount, depositor); the recipient is our own shielded address.
        const tx = await buildDepositTransaction({
          client,
          feePayer: identity.address,
          recipient: shielded,
          asset: mint,
          splTokenAccount: ata,
          amount: amountBase,
        });
        const sent = await submit(tx);
        await sync(sent.slot);
        return { signature: sent.signature };
      }),

    split: (parts, o) =>
      serial(async () => {
        if (!Number.isInteger(parts) || parts < 2) throw new AgentError("SDK_INVALID_AMOUNT", "split needs at least 2 parts");
        const mint = mintOf(o?.asset);
        await sync();
        const tx = await buildSplitTransaction({ client, wallet, keys: identity.keys, feePayer: identity.address, asset: mint, parts });
        const sent = await submit(tx);
        await sync(sent.slot);
        return { signature: sent.signature };
      }),

    async privateTransfer(recipientShieldedAddress, amountBase, o) {
      live();
      if (amountBase <= 0n) throw new AgentError("SDK_INVALID_AMOUNT", "transfer amount must be positive");
      const bytes = decodeBase58(recipientShieldedAddress);
      if (bytes === null || bytes.length !== 99)
        throw new AgentError("SDK_CONFIG_INVALID", "recipient shielded address is not 99 bytes of base58");
      const recipient = ShieldedAddress.fromBytes(bytes as never);
      const mint = mintOf(o?.asset);
      try {
        // UTXO selection (sync plus build) is serial; signing, sending and confirming overlap, so a split balance pays concurrently.
        // A build leases its input notes for 120 s. Its new lease ids are kept so a build that is then not sent gives its
        // notes back (Rings' own build releases them only when the build itself fails). _reservationEntries and
        // _releaseReservation are @internal Wallet methods of the exactly pinned @heliuslabs/spr: recheck on upgrade.
        const build = (requireSlot?: bigint) =>
          serial(async () => {
            await sync(requireSlot);
            const before = new Set(wallet._reservationEntries().map((r) => r.id));
            const tx = await buildTransferTransaction({
              client,
              wallet,
              keys: identity.keys,
              feePayer: identity.address,
              recipient,
              asset: mint,
              amount: amountBase,
            });
            return { tx, leases: wallet._reservationEntries().flatMap((r) => (before.has(r.id) ? [] : [r.id])) };
          });
        const { tx, leases } = await buildWhenFundsLand({
          build,
          inFlight,
          lastLandedSlot: () => lastLandedSlot,
          balanceCovers: () => spendableTotal(mint) >= amountBase,
          signal: o?.signal,
        });
        // The last chance to stop. No await between the check and onSigning, so an abort lands either before (nothing
        // signed, and this build's leased notes go back) or after (the caller already knows the transfer may happen).
        if (o?.signal?.aborted === true) {
          for (const id of leases) wallet._releaseReservation(id);
          o.signal.throwIfAborted();
        }
        o?.onSigning?.();
        const submitting = submit(tx, o?.onSigned);
        const landed = submitting.then(
          (s) => {
            if (lastLandedSlot === undefined || s.slot > lastLandedSlot) lastLandedSlot = s.slot;
            return s.slot;
          },
          () => undefined,
        );
        inFlight.add(landed);
        try {
          const sent = await submitting;
          return { signature: sent.signature };
        } finally {
          inFlight.delete(landed);
        }
      } catch (e) {
        throw mapSprError(e);
      }
    },

    merge: (o) =>
      serial(async () => {
        const mint = mintOf(o?.asset);
        await sync();
        const tx = await buildMergeTransaction({ client, wallet, keys: identity.keys, feePayer: identity.address, asset: mint });
        const sent = await submit(tx);
        await sync(sent.slot);
        return { signature: sent.signature };
      }),

    withdraw: (to, amountBase, o) =>
      serial(async () => {
        if (amountBase <= 0n) throw new AgentError("SDK_INVALID_AMOUNT", "withdraw amount must be positive");
        if (!isAddress(to)) throw new AgentError("SDK_CONFIG_INVALID", "the withdraw target is not a Solana address");
        const mint = mintOf(o?.asset);
        await sync();
        // Public on chain: the amount and the recipient are visible. The agent pays the fee.
        const tx = await buildWithdrawalTransaction({
          client,
          wallet,
          keys: identity.keys,
          feePayer: identity.address,
          recipient: address(to),
          asset: mint,
          amount: amountBase,
        });
        const sent = await submit(tx);
        await sync(sent.slot);
        return { signature: sent.signature };
      }),

    history: () => notYet("history"),

    signExternalMessage(message) {
      live();
      return identity.signExternal(message);
    },

    close() {
      if (closed) return;
      closed = true;
      identity.destroy();
    },
  };
}
