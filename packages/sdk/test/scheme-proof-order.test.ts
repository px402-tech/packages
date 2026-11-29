// The sender proof is signed and the journal told (markSubmitted) after signing and before the send, so a
// failure of either stops the transfer; the signal stops a call only before anything is signed.
import { describe, expect, test } from "bun:test";
import { SOLANA_DEVNET, claimMessageText, type PrivateTransferRequirements } from "@px402-tech/types";
import { createPrivateTransferScheme, openJournal, type CapsPolicy, type JournalHandle } from "../src";
import { USDC_MINT } from "../src/config";
import { fakeWallet, type FakeWallet } from "./support/fake-wallet";

const caps: CapsPolicy = { perRequestBase: 50_000n, dailyBase: 500_000n, totalBase: 5_000_000n };
const NONCE = "N".repeat(43);

const requirement = () =>
  ({
    scheme: "private-transfer",
    network: SOLANA_DEVNET,
    amount: "10000",
    asset: USDC_MINT.devnet,
    payTo: "CLyq6eUoZ5G2a7Be8X1fuoad7MN8y1JAr7PHvbxZo5XF",
    maxTimeoutSeconds: 300,
    extra: {
      nonce: NONCE,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      routeId: "demo",
      receiverShieldedAddress:
        "r8AvGJ821tgHJUfz33oEZU5Dw9bvQMzLYrGSXqMKRi8cuY6zph6JQPT5M5z2WENb2HcNE6GZVzKsbrMxi5d5R73cZQQTutwVeWJY9Ef2p6vLv5iE8bHP6GLr12pZmT8DMUeo24",
      ringsProgramId: "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
      bindingMode: "sender_proof",
      claimDomain: "x402-private/claim/v1",
    },
  }) as unknown as PrivateTransferRequirements & Parameters<ReturnType<typeof createPrivateTransferScheme>["createPaymentPayload"]>[1];

interface Recorded {
  readonly wallet: FakeWallet;
  readonly journal: JournalHandle;
  readonly calls: string[];
  readonly submitted: { signature: string; senderProof: string | undefined }[];
}

/** A fake wallet and an in-memory journal that write every step into one ordered list. */
function recorded(): Recorded {
  const calls: string[] = [];
  const submitted: { signature: string; senderProof: string | undefined }[] = [];
  const wallet = fakeWallet();
  const sign = wallet.signExternalMessage.bind(wallet);
  wallet.signExternalMessage = async (m) => {
    calls.push("proof");
    return sign(m);
  };
  wallet.afterSigned = () => void calls.push("send");
  const inner = openJournal({ path: ":memory:", caps });
  const journal: JournalHandle = {
    ...inner,
    async reserve(input) {
      calls.push("reserve");
      return inner.reserve(input);
    },
    async markSubmitted(nonce, signature, senderProof) {
      calls.push("markSubmitted");
      submitted.push({ signature, senderProof });
      return inner.markSubmitted(nonce, signature, senderProof);
    },
  };
  return { wallet, journal, calls, submitted };
}

const schemeFor = (r: Recorded, signal?: AbortSignal) =>
  createPrivateTransferScheme(r.wallet, r.journal, caps, {
    origin: "https://p.example",
    traceId: "t",
    network: "devnet",
    maxPriceBase: 20_000n,
    allowedOrigins: ["https://p.example"],
    ...(signal === undefined ? {} : { signal }),
  });

describe("proof, then markSubmitted, then send", () => {
  test("the order, and the journal gets the same proof the claim carries", async () => {
    const r = recorded();
    const out = await schemeFor(r).createPaymentPayload(2, requirement());
    expect(r.calls).toEqual(["reserve", "proof", "markSubmitted", "send"]);
    const payload = out.payload as { signature: string; senderProof: string };
    expect(r.submitted).toEqual([{ signature: payload.signature, senderProof: payload.senderProof }]);
    expect(r.wallet.transfers).toHaveLength(1);
  });

  test("the proof is over the claim message for the signed transaction", async () => {
    const r = recorded();
    const seen: string[] = [];
    const sign = r.wallet.signExternalMessage;
    r.wallet.signExternalMessage = async (m) => {
      seen.push(new TextDecoder().decode(m));
      return sign(m);
    };
    const out = await schemeFor(r).createPaymentPayload(2, requirement());
    const signature = (out.payload as { signature: string }).signature;
    expect(seen).toEqual([claimMessageText({ nonce: NONCE, txSignature: signature as never, routeId: "demo", amountBase: "10000" })]);
  });

  test("a failing proof: no send, no markSubmitted, the reservation is released", async () => {
    const r = recorded();
    r.wallet.signExternalMessage = async () => {
      throw new Error("remote signer down");
    };
    await expect(schemeFor(r).createPaymentPayload(2, requirement())).rejects.toThrow("remote signer down");
    expect(r.calls).not.toContain("send");
    expect(r.calls).not.toContain("markSubmitted");
    expect(r.wallet.transfers).toHaveLength(0);
    expect(r.journal.get(NONCE)).toMatchObject({ status: "released", signature: null });
  });

  test("a failing markSubmitted (a revoked hosted agent): no send, the reservation is released", async () => {
    const r = recorded();
    const journal: JournalHandle = {
      ...r.journal,
      async markSubmitted() {
        r.calls.push("markSubmitted");
        throw new Error("agent revoked");
      },
    };
    const scheme = createPrivateTransferScheme(r.wallet, journal, caps, {
      origin: "https://p.example",
      traceId: "t",
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["https://p.example"],
    });
    await expect(scheme.createPaymentPayload(2, requirement())).rejects.toThrow("agent revoked");
    expect(r.calls).toEqual(["reserve", "proof", "markSubmitted"]);
    expect(r.wallet.transfers).toHaveLength(0);
    expect(r.journal.get(NONCE)?.status).toBe("released");
  });

  test("a resumed claim signs the identical proof again and sends nothing", async () => {
    const r = recorded();
    r.wallet.afterSigned = () => {
      throw new Error("process died after the send was decided");
    };
    await expect(schemeFor(r).createPaymentPayload(2, requirement())).rejects.toThrow("process died");
    const first = r.submitted[0];
    delete r.wallet.afterSigned;
    const out = await schemeFor(r).createPaymentPayload(2, requirement());
    expect(r.wallet.transfers).toHaveLength(0);
    expect((out.payload as { senderProof: string }).senderProof).toBe(first?.senderProof ?? "");
  });
});

describe("the signal", () => {
  test("already aborted: nothing is reserved and nothing sent", async () => {
    const r = recorded();
    const c = new AbortController();
    c.abort();
    await expect(schemeFor(r, c.signal).createPaymentPayload(2, requirement())).rejects.toBeDefined();
    expect(r.calls).toEqual([]);
    expect(r.journal.history()).toHaveLength(0);
  });

  test("aborted after the reservation: released as aborted, nothing signed or sent", async () => {
    const r = recorded();
    const c = new AbortController();
    const journal: JournalHandle = {
      ...r.journal,
      async reserve(input) {
        const verdict = await r.journal.reserve(input);
        c.abort();
        return verdict;
      },
    };
    const scheme = createPrivateTransferScheme(r.wallet, journal, caps, {
      origin: "https://p.example",
      traceId: "t",
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["https://p.example"],
      signal: c.signal,
    });
    await expect(scheme.createPaymentPayload(2, requirement())).rejects.toBeDefined();
    expect(r.calls).toEqual(["reserve"]);
    expect(r.journal.get(NONCE)).toMatchObject({ status: "released", code: "aborted" });
  });

  test("an abort after signing does not stop the send", async () => {
    const r = recorded();
    const c = new AbortController();
    const sign = r.wallet.signExternalMessage;
    r.wallet.signExternalMessage = async (m) => {
      c.abort();
      return sign(m);
    };
    await schemeFor(r, c.signal).createPaymentPayload(2, requirement());
    expect(r.calls).toEqual(["reserve", "proof", "markSubmitted", "send"]);
    expect(r.journal.get(NONCE)?.status).toBe("submitted");
  });
});
