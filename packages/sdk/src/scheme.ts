// file: packages/sdk/src/scheme.ts
// The x402 client scheme for `private-transfer`. Order of the work for one 402, and why:
//   1. refuse by price ceiling and origin, before anything is reserved or built (no transfer can follow a refusal);
//   2. reserve in the journal (caps, UNIQUE nonce) in one transaction;
//   3. build and sign one private transfer to the receiver's shielded address, with `owner` never set; then,
//      after signing and before the send, sign the claim message with the agent key (the sender proof) and tell the
//      journal (markSubmitted). Either failing stops the send, so nothing reaches the chain without its proof and its
//      journal row, and a crash at any later point resumes the claim from the journal and never transfers twice;
//   4. hand back the payload.
import type { PaymentRequirements, SchemeNetworkClient } from "@x402/core/types";
import {
  PRIVATE_TRANSFER_SCHEME,
  PrivateTransferExtraSchema,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  TxSignatureSchema,
  claimMessageText,
  encodeBase58,
} from "@px402-tech/types";
import { USDC_MINT } from "./config";
import type { CapsPolicy } from "./caps";
import { AgentError } from "./errors";
import type { JournalHandle } from "./journal";
import { originAllowed } from "./origin-match";
import type { AgentWallet } from "./wallet";

export interface SchemeOptions {
  /** The origin of the URL being paid for, from the request, never from the provider's 402 (which could lie). */
  readonly origin: string;
  /** The SDK's own ULID for this paid call; also sent as x-request-id. */
  readonly traceId: string;
  readonly network: "devnet" | "mainnet";
  readonly maxPriceBase: bigint;
  /** Required: only these origins may be paid, and an empty list refuses every origin (KEY-3). */
  readonly allowedOrigins: readonly string[];
  /**
   * The origin of the response that carried the 402 (after any redirect). It must equal `origin`: a 402 that arrived
   * through a redirect names a receiver chosen by another party than the one the caller asked to pay (KEY-2).
   * Defaults to `origin` for callers that have no response to inspect.
   */
  readonly responseOrigin?: () => string;
  /** Checked before the reservation and before the transfer; never between signing and the send. */
  readonly signal?: AbortSignal;
}

export const x402NetworkOf = (network: "devnet" | "mainnet"): typeof SOLANA_DEVNET | typeof SOLANA_MAINNET =>
  network === "devnet" ? SOLANA_DEVNET : SOLANA_MAINNET;

export function createPrivateTransferScheme(
  wallet: AgentWallet,
  journal: JournalHandle,
  caps: CapsPolicy,
  opts: SchemeOptions,
): SchemeNetworkClient {
  return {
    scheme: PRIVATE_TRANSFER_SCHEME,
    async createPaymentPayload(x402Version, req: PaymentRequirements) {
      const extra = PrivateTransferExtraSchema.safeParse(req.extra);
      if (!extra.success || !/^[0-9]+$/.test(req.amount))
        throw new AgentError("SDK_UNSUPPORTED_REQUIREMENT", "the 402 is not a well-formed private-transfer requirement");
      const e = extra.data;
      if (e.bindingMode !== "sender_proof")
        throw new AgentError("SDK_UNSUPPORTED_REQUIREMENT", `binding mode ${e.bindingMode} is not supported by this SDK`);
      if (req.network !== x402NetworkOf(opts.network) || req.asset !== USDC_MINT[opts.network]) {
        throw new AgentError("SDK_UNSUPPORTED_REQUIREMENT", "the 402 asks for another network or asset than this wallet pays in");
      }
      const amountBase = BigInt(req.amount);

      // 1. Refusals first. Nothing has been reserved, built or sent yet.
      if (amountBase > opts.maxPriceBase)
        throw new AgentError("SDK_PRICE_ABOVE_MAX", `price ${amountBase} is above PX402_MAX_PRICE_BASE ${opts.maxPriceBase}`);
      const respondedFrom = opts.responseOrigin?.() ?? opts.origin;
      if (respondedFrom !== opts.origin) {
        throw new AgentError(
          "SDK_ORIGIN_NOT_ALLOWED",
          `the 402 came from ${respondedFrom}, not from ${opts.origin}; redirects to another origin are not paid`,
        );
      }
      // `?? []` for JavaScript callers that omit the list: fail closed, never "any origin" (KEY-3).
      const allowed = (opts.allowedOrigins as readonly string[] | undefined) ?? [];
      if (!originAllowed(allowed, opts.origin)) {
        throw new AgentError(
          "SDK_ORIGIN_NOT_ALLOWED",
          allowed.length === 0
            ? "PX402_ALLOWED_ORIGINS is unset or empty, so no origin may be paid; set it to a comma list such as https://api.example.com"
            : `origin ${opts.origin} is not in PX402_ALLOWED_ORIGINS`,
        );
      }
      if (amountBase > caps.perRequestBase) throw new AgentError("SDK_CAP_EXCEEDED", "price is above the per-request cap");

      opts.signal?.throwIfAborted();

      // 2. Reserve, or find the earlier attempt for this very nonce (a resumed claim).
      let entry = journal.get(e.nonce);
      if (entry === undefined) {
        const verdict = await journal.reserve({
          nonce: e.nonce,
          origin: opts.origin,
          routeId: e.routeId,
          amountBase,
          traceId: opts.traceId,
        });
        if (verdict === "cap_exceeded") throw new AgentError("SDK_CAP_EXCEEDED", "this payment would exceed a spending cap");
        entry = journal.get(e.nonce);
      } else if (
        entry.status === "reserved" &&
        entry.signature === null &&
        (entry.amountBase !== amountBase || entry.routeId !== e.routeId || entry.origin !== opts.origin)
      ) {
        // Nothing was signed under the old terms, so the caps only ever counted those. A provider that reissues the
        // nonce at another price must be judged afresh, not paid at the new price out of the old reservation (KEY-6).
        const verdict = await journal.rereserve({
          nonce: e.nonce,
          origin: opts.origin,
          routeId: e.routeId,
          amountBase,
          traceId: opts.traceId,
        });
        if (verdict === "cap_exceeded") throw new AgentError("SDK_CAP_EXCEEDED", "this payment would exceed a spending cap");
        entry = journal.get(e.nonce);
      }
      if (entry === undefined) throw new AgentError("SDK_JOURNAL_DUPLICATE", "journal entry vanished");
      if (entry.status === "released" || entry.status === "rejected")
        throw new AgentError("SDK_JOURNAL_DUPLICATE", `nonce already ${entry.status} in the journal`);

      // The sender proof: the agent key (the transaction's single public signer) signs the claim message.
      const proveClaim = async (sig: string): Promise<string> => {
        const message = new TextEncoder().encode(
          claimMessageText({ nonce: e.nonce, txSignature: TxSignatureSchema.parse(sig), routeId: e.routeId, amountBase: req.amount }),
        );
        return encodeBase58(await wallet.signExternalMessage(message));
      };

      // 3. Transfer once. A `submitted` entry already has its signature: skip straight to the claim, signing the proof
      // again (Ed25519 is deterministic, so it is the same proof).
      let signature = entry.signature;
      let senderProof: string | undefined;
      if (signature === null) {
        const signal = opts.signal;
        try {
          signal?.throwIfAborted();
          const sent = await wallet.privateTransfer(e.receiverShieldedAddress, amountBase, {
            asset: req.asset,
            ...(signal === undefined ? {} : { signal }),
            onSigned: async (sig) => {
              senderProof = await proveClaim(sig);
              await journal.markSubmitted(e.nonce, sig, senderProof);
            },
          });
          signature = TxSignatureSchema.parse(sent.signature);
        } catch (cause) {
          // Still `reserved` means markSubmitted never ran, so nothing was sent: give the reservation back.
          if (journal.get(e.nonce)?.status === "reserved") {
            const reason = signal?.aborted === true ? "aborted" : cause instanceof AgentError ? cause.code : "transfer_failed";
            await journal.release(e.nonce, reason);
          }
          throw cause;
        }
      }
      senderProof ??= await proveClaim(signature);

      // 4. The payload.
      return { x402Version, payload: { nonce: e.nonce, signature, senderProof, bindingMode: e.bindingMode } };
    },
  };
}
