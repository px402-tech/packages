import { generateKeyPairSync, randomBytes, sign as edSign, type KeyObject } from "node:crypto";
import { encodeBase58 } from "@px402-tech/types";
import type { AgentWallet } from "../../src/wallet";

export interface FakeWallet extends AgentWallet {
  readonly transfers: { recipient: string; amountBase: bigint }[];
  readonly publicKey: KeyObject;
  /** Called inside privateTransfer after the signature is known (as the real wallet does), before it returns. */
  afterSigned?: () => void | Promise<void>;
  nextSignature: string;
}

export const newSignature = (): string => encodeBase58(new Uint8Array(randomBytes(64)));

export function fakeWallet(): FakeWallet {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const w: FakeWallet = {
    transfers: [],
    publicKey,
    nextSignature: newSignature(),
    address: () => "AgentAddr1111111111111111111111111111111111",
    shieldedAddress: () => "shielded",
    balance: async () => ({ privateBase: 0n, publicBase: 0n, syncedSlot: 0n }),
    deposit: async () => ({ signature: "x" }),
    split: async () => ({ signature: "x" }),
    merge: async () => ({ signature: "x" }),
    withdraw: async () => ({ signature: "x" }),
    history: async () => [],
    async privateTransfer(recipient, amountBase, opts) {
      const signature = w.nextSignature;
      w.nextSignature = newSignature();
      if (opts?.onSigned !== undefined) await opts.onSigned(signature);
      if (w.afterSigned !== undefined) await w.afterSigned();
      w.transfers.push({ recipient, amountBase });
      return { signature };
    },
    async signExternalMessage(message) {
      return new Uint8Array(edSign(null, message, privateKey));
    },
    close: () => undefined,
  };
  return w;
}
