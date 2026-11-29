import { verify as edVerify } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  PrivateTransferExtraSchema,
  SOLANA_DEVNET,
  claimMessageText,
  decodeBase58,
  type PrivateTransferRequirements,
} from "@px402-tech/types";
import { AgentError, createPrivateTransferScheme, openJournal, type CapsPolicy } from "../src";
import { USDC_MINT } from "../src/config";
import { fakeWallet, newSignature } from "./support/fake-wallet";

const caps: CapsPolicy = { perRequestBase: 50_000n, dailyBase: 500_000n, totalBase: 5_000_000n };
const nonce = (n: number) => String(n).padStart(43, "N");

function requirement(over: { amount?: string; nonce?: string } = {}) {
  return {
    scheme: "private-transfer",
    network: SOLANA_DEVNET,
    amount: over.amount ?? "10000",
    asset: USDC_MINT.devnet,
    payTo: "CLyq6eUoZ5G2a7Be8X1fuoad7MN8y1JAr7PHvbxZo5XF",
    maxTimeoutSeconds: 300,
    extra: {
      nonce: over.nonce ?? nonce(1),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      routeId: "demo",
      receiverShieldedAddress:
        "r8AvGJ821tgHJUfz33oEZU5Dw9bvQMzLYrGSXqMKRi8cuY6zph6JQPT5M5z2WENb2HcNE6GZVzKsbrMxi5d5R73cZQQTutwVeWJY9Ef2p6vLv5iE8bHP6GLr12pZmT8DMUeo24",
      ringsProgramId: "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
      bindingMode: "sender_proof",
      claimDomain: "x402-private/claim/v1",
    },
  } as unknown as PrivateTransferRequirements & Parameters<ReturnType<typeof createPrivateTransferScheme>["createPaymentPayload"]>[1];
}

const setup = (o: { allowedOrigins?: string[]; maxPriceBase?: bigint; responseOrigin?: () => string } = {}) => {
  const wallet = fakeWallet();
  const journal = openJournal({ path: ":memory:", caps });
  const scheme = createPrivateTransferScheme(wallet, journal, caps, {
    origin: "https://p.example",
    traceId: "01TRACETRACETRACETRACETRAC",
    network: "devnet",
    maxPriceBase: o.maxPriceBase ?? 20_000n,
    allowedOrigins: o.allowedOrigins ?? ["https://p.example"],
    ...(o.responseOrigin === undefined ? {} : { responseOrigin: o.responseOrigin }),
  });
  return { wallet, journal, scheme };
};

describe("refusals happen before any transfer", () => {
  test("a price above PX402_MAX_PRICE_BASE", async () => {
    const { wallet, journal, scheme } = setup();
    await expect(scheme.createPaymentPayload(2, requirement({ amount: "20001" }))).rejects.toMatchObject({ code: "SDK_PRICE_ABOVE_MAX" });
    expect(wallet.transfers).toHaveLength(0);
    expect(journal.history()).toHaveLength(0); // not even reserved
  });

  test("an origin outside PX402_ALLOWED_ORIGINS", async () => {
    const { wallet, journal, scheme } = setup({ allowedOrigins: ["https://other.example"] });
    await expect(scheme.createPaymentPayload(2, requirement())).rejects.toMatchObject({ code: "SDK_ORIGIN_NOT_ALLOWED" });
    expect(wallet.transfers).toHaveLength(0);
    expect(journal.history()).toHaveLength(0);
  });

  test("a cap would be exceeded: refused, nothing sent, nothing reserved", async () => {
    const wallet = fakeWallet();
    const tight: CapsPolicy = { perRequestBase: 50_000n, dailyBase: 10_000n, totalBase: 5_000_000n };
    const journal = openJournal({ path: ":memory:", caps: tight });
    const scheme = createPrivateTransferScheme(wallet, journal, tight, {
      origin: "https://p.example",
      traceId: "t",
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["https://p.example"],
    });
    await scheme.createPaymentPayload(2, requirement({ nonce: nonce(1) }));
    await expect(scheme.createPaymentPayload(2, requirement({ nonce: nonce(2) }))).rejects.toMatchObject({ code: "SDK_CAP_EXCEEDED" });
    expect(wallet.transfers).toHaveLength(1);
  });

  test("another network or asset, or a binding mode this SDK cannot do", async () => {
    const { wallet, scheme } = setup();
    const wrongAsset = requirement();
    (wrongAsset as { asset: string }).asset = "So11111111111111111111111111111111111111112";
    await expect(scheme.createPaymentPayload(2, wrongAsset)).rejects.toMatchObject({ code: "SDK_UNSUPPORTED_REQUIREMENT" });
    const tagged = requirement();
    (tagged.extra as { bindingMode: string }).bindingMode = "memo";
    await expect(scheme.createPaymentPayload(2, tagged)).rejects.toMatchObject({ code: "SDK_UNSUPPORTED_REQUIREMENT" });
    expect(wallet.transfers).toHaveLength(0);
  });
});

describe("KEY-3: the scheme never means 'any origin'", () => {
  test("an empty list, and a missing list from a JavaScript caller, refuse every origin before any transfer", async () => {
    for (const allowedOrigins of [[], undefined]) {
      const wallet = fakeWallet();
      const journal = openJournal({ path: ":memory:", caps });
      const scheme = createPrivateTransferScheme(wallet, journal, caps, {
        origin: "https://p.example",
        traceId: "t",
        network: "devnet",
        maxPriceBase: 20_000n,
        allowedOrigins: allowedOrigins as never,
      });
      await expect(scheme.createPaymentPayload(2, requirement())).rejects.toMatchObject({ code: "SDK_ORIGIN_NOT_ALLOWED" });
      expect(wallet.transfers).toHaveLength(0);
      expect(journal.history()).toHaveLength(0);
    }
  });
});

describe("KEY-2: the 402 must come from the origin that was asked", () => {
  test("a 402 whose response came from another origin is refused before any transfer, even if that origin is allowed", async () => {
    const { wallet, journal, scheme } = setup({
      allowedOrigins: ["https://p.example", "https://evil.example"],
      responseOrigin: () => "https://evil.example",
    });
    await expect(scheme.createPaymentPayload(2, requirement())).rejects.toMatchObject({ code: "SDK_ORIGIN_NOT_ALLOWED" });
    expect(wallet.transfers).toHaveLength(0);
    expect(journal.history()).toHaveLength(0);
  });
});

describe("KEY-6: a resumed reservation is paid only under the terms it was reserved with", () => {
  const route = (routeId: string) => {
    const r = requirement();
    (r.extra as { routeId: string }).routeId = routeId;
    return r;
  };
  const crashedReservation = async (journal: ReturnType<typeof openJournal>, over: { amountBase?: bigint; routeId?: string } = {}) =>
    journal.reserve({
      nonce: nonce(1),
      origin: "https://p.example",
      routeId: over.routeId ?? "demo",
      amountBase: over.amountBase ?? 10_000n,
      traceId: "t",
    });

  test("the same terms resume as before", async () => {
    const { wallet, journal, scheme } = setup();
    await crashedReservation(journal);
    await scheme.createPaymentPayload(2, requirement());
    expect(wallet.transfers).toEqual([expect.objectContaining({ amountBase: 10_000n })]);
    expect(journal.history()).toHaveLength(1);
  });

  test("a higher price on the same nonce is re-reserved, so the journal and the caps count what is actually sent", async () => {
    const { wallet, journal, scheme } = setup();
    await crashedReservation(journal);
    await scheme.createPaymentPayload(2, requirement({ amount: "20000" }));
    expect(wallet.transfers).toEqual([expect.objectContaining({ amountBase: 20_000n })]);
    expect(journal.get(nonce(1))).toMatchObject({ status: "submitted", amountBase: 20_000n });
    expect(await journal.spentSince(new Date(0))).toBe(20_000n); // not 30_000, not 10_000
  });

  test("a higher price that no longer fits a cap is refused, nothing is sent, and the stale reservation is released", async () => {
    const wallet = fakeWallet();
    const tight: CapsPolicy = { perRequestBase: 50_000n, dailyBase: 15_000n, totalBase: 5_000_000n };
    const journal = openJournal({ path: ":memory:", caps: tight });
    const scheme = createPrivateTransferScheme(wallet, journal, tight, {
      origin: "https://p.example",
      traceId: "t",
      network: "devnet",
      maxPriceBase: 20_000n,
      allowedOrigins: ["https://p.example"],
    });
    await crashedReservation(journal);
    await expect(scheme.createPaymentPayload(2, requirement({ amount: "20000" }))).rejects.toMatchObject({ code: "SDK_CAP_EXCEEDED" });
    expect(wallet.transfers).toHaveLength(0);
    expect(journal.get(nonce(1))).toMatchObject({ status: "released", code: "terms_changed" });
  });

  test("another route on the same nonce is re-reserved too", async () => {
    const { wallet, journal, scheme } = setup();
    await crashedReservation(journal, { routeId: "cheap" });
    await scheme.createPaymentPayload(2, route("demo"));
    expect(wallet.transfers).toHaveLength(1);
    expect(journal.get(nonce(1))).toMatchObject({ routeId: "demo", status: "submitted" });
  });

  test("a submitted entry is never rewritten: its transfer already left", async () => {
    const { journal } = setup();
    await crashedReservation(journal);
    await journal.markSubmitted(nonce(1), newSignature());
    expect(
      await journal.rereserve({ nonce: nonce(1), origin: "https://p.example", routeId: "demo", amountBase: 20_000n, traceId: "t" }),
    ).toBe("not_replaceable");
    expect(journal.get(nonce(1))?.amountBase).toBe(10_000n);
  });
});

describe("the payment", () => {
  test("one transfer to the receiver's shielded address, and a claim signed by the agent key over the claim message", async () => {
    const { wallet, journal, scheme } = setup();
    const req = requirement();
    const out = await scheme.createPaymentPayload(2, req);
    expect(wallet.transfers).toEqual([
      { recipient: PrivateTransferExtraSchema.parse(req.extra).receiverShieldedAddress, amountBase: 10_000n },
    ]);
    const payload = out.payload as { nonce: string; signature: string; senderProof: string; bindingMode: string };
    expect(payload.nonce).toBe(nonce(1));
    expect(payload.bindingMode).toBe("sender_proof");
    const message = new TextEncoder().encode(
      claimMessageText({ nonce: nonce(1), txSignature: payload.signature as never, routeId: "demo", amountBase: "10000" }),
    );
    expect(edVerify(null, message, wallet.publicKey, decodeBase58(payload.senderProof) ?? new Uint8Array())).toBe(true);
    expect(journal.get(nonce(1))).toMatchObject({
      status: "submitted",
      signature: payload.signature,
      traceId: "01TRACETRACETRACETRACETRAC",
      amountBase: 10_000n,
    });
  });

  test("a crash after markSubmitted resumes the claim and never transfers twice", async () => {
    const { wallet, journal, scheme } = setup();
    wallet.afterSigned = () => {
      throw new Error("process died after the signature was journaled");
    };
    await expect(scheme.createPaymentPayload(2, requirement())).rejects.toThrow("process died");
    const crashed = journal.get(nonce(1));
    expect(crashed?.status).toBe("submitted"); // not released: it may have reached the chain
    expect(crashed?.signature).not.toBeNull();
    expect(wallet.transfers).toHaveLength(0);

    delete wallet.afterSigned;
    const out = await scheme.createPaymentPayload(2, requirement()); // the same nonce again, as a restart would
    expect(wallet.transfers).toHaveLength(0); // no second transfer
    expect((out.payload as { signature: string }).signature).toBe(crashed?.signature ?? "");
  });

  test("a failure before signing releases the reservation", async () => {
    const { wallet, journal, scheme } = setup();
    wallet.privateTransfer = async () => {
      throw new AgentError("SDK_INSUFFICIENT_PRIVATE_BALANCE", "no funds");
    };
    await expect(scheme.createPaymentPayload(2, requirement())).rejects.toMatchObject({ code: "SDK_INSUFFICIENT_PRIVATE_BALANCE" });
    expect(journal.get(nonce(1))).toMatchObject({ status: "released", code: "SDK_INSUFFICIENT_PRIVATE_BALANCE" });
    expect(newSignature()).toBeString();
  });
});
