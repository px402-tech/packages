// withdrawAll moves the whole private balance, merging when one withdrawal cannot spend every note, and reports
// what is left when its rounds run out.
import { describe, expect, test } from "bun:test";
import { AgentError, withdrawAll } from "../src";
import { fakeWallet, type FakeWallet } from "./support/fake-wallet";

const TO = "CLyq6eUoZ5G2a7Be8X1fuoad7MN8y1JAr7PHvbxZo5XF";

/** Notes as amounts; a withdrawal may spend at most `maxInputs` of them, and a merge folds up to `mergeInputs` into one. */
function noteWallet(notes: bigint[], o: { maxInputs?: number; mergeInputs?: number } = {}): FakeWallet & { log: string[] } {
  const maxInputs = o.maxInputs ?? 4;
  const mergeInputs = o.mergeInputs ?? 3;
  const log: string[] = [];
  const w = fakeWallet() as FakeWallet & { log: string[] };
  Object.assign(w, {
    log,
    balance: async () => ({ privateBase: notes.reduce((a, b) => a + b, 0n), publicBase: 0n, syncedSlot: 0n }),
    withdraw: async (to: string, amountBase: bigint, opts?: { asset?: string }) => {
      log.push(`withdraw ${amountBase} ${to} ${opts?.asset ?? "-"}`);
      if (notes.length > maxInputs) throw new AgentError("SDK_TOO_MANY_INPUTS", "merge first");
      notes.splice(0, notes.length);
      return { signature: `w${log.length}` };
    },
    merge: async (opts?: { asset?: string }) => {
      log.push(`merge ${opts?.asset ?? "-"}`);
      const folded = notes.splice(0, mergeInputs);
      notes.push(folded.reduce((a, b) => a + b, 0n));
      return { signature: `m${log.length}` };
    },
  });
  return w;
}

describe("withdrawAll", () => {
  test("a balance one withdrawal can spend moves in one transaction", async () => {
    const w = noteWallet([5n, 7n]);
    expect(await withdrawAll(w, TO, { asset: "MINT" })).toEqual({ movedBase: 12n, remainingBase: 0n, signatures: ["w1"] });
    expect(w.log).toEqual([`withdraw 12 ${TO} MINT`]);
  });

  test("too many notes: merge, then withdraw everything", async () => {
    const w = noteWallet([1n, 1n, 1n, 1n, 1n, 1n]); // 6 notes, 4 per withdrawal, merge folds 3
    const r = await withdrawAll(w, TO);
    expect(r).toEqual({ movedBase: 6n, remainingBase: 0n, signatures: ["m2", "w3"] });
    expect(w.log).toEqual([`withdraw 6 ${TO} -`, "merge -", `withdraw 6 ${TO} -`]);
  });

  test("rounds run out: a partial result names what is still private", async () => {
    const w = noteWallet(Array<bigint>(20).fill(1n), { maxInputs: 2, mergeInputs: 2 });
    const r = await withdrawAll(w, TO, { maxRounds: 3 });
    expect(r.movedBase).toBe(0n);
    expect(r.remainingBase).toBe(20n);
    expect(r.signatures).toHaveLength(3); // three merges
  });

  test("nothing private: nothing sent", async () => {
    const w = noteWallet([]);
    expect(await withdrawAll(w, TO)).toEqual({ movedBase: 0n, remainingBase: 0n, signatures: [] });
    expect(w.log).toEqual([]);
  });

  test("any other failure propagates, and so does a failing merge", async () => {
    const broken = noteWallet([5n]);
    broken.withdraw = async () => {
      throw new AgentError("SDK_TX_FAILED", "no SOL for the fee");
    };
    await expect(withdrawAll(broken, TO)).rejects.toMatchObject({ code: "SDK_TX_FAILED" });

    const noMerge = noteWallet(Array<bigint>(9).fill(1n));
    noMerge.merge = async () => {
      throw new Error("WALLET_USER_REGISTRY_RECORD_NOT_FOUND");
    };
    await expect(withdrawAll(noMerge, TO)).rejects.toThrow("WALLET_USER_REGISTRY_RECORD_NOT_FOUND");
  });

  test("a failure after funds moved returns what moved and a fresh balance, not the error", async () => {
    const w = noteWallet([5n]);
    let reads = 0;
    const balance = w.balance;
    // The read after the withdrawal times out once, then the retry works.
    w.balance = async (a) => {
      if (++reads === 2) throw new AgentError("SDK_TX_FAILED", "indexer timeout");
      return balance(a);
    };
    expect(await withdrawAll(w, TO)).toEqual({ movedBase: 5n, remainingBase: 0n, signatures: ["w1"] });
  });

  test("a withdrawal that throws after landing, once something moved, counts by the balance read after it", async () => {
    const w = fakeWallet();
    let left = 12n;
    let calls = 0;
    w.balance = async () => ({ privateBase: left, publicBase: 0n, syncedSlot: 0n });
    w.withdraw = async (_to, amount) => {
      left -= amount;
      if (++calls === 1) {
        left += 7n; // a payment received between the rounds
        return { signature: "first" };
      }
      throw new AgentError("SDK_TX_FAILED", "confirmation timed out");
    };
    expect(await withdrawAll(w, TO)).toEqual({ movedBase: 19n, remainingBase: 0n, signatures: ["first"] });
  });

  test("when the balance cannot be read again, the result is unconfirmed with the last known remainder", async () => {
    const w = noteWallet([5n]);
    let reads = 0;
    const balance = w.balance;
    w.balance = async (a) => {
      if (++reads >= 2) throw new AgentError("SDK_TX_FAILED", "rpc down");
      return balance(a);
    };
    expect(await withdrawAll(w, TO)).toEqual({ movedBase: 5n, remainingBase: 0n, signatures: ["w1"], unconfirmed: true });
  });

  test("maxRounds must be a positive integer", async () => {
    await expect(withdrawAll(noteWallet([1n]), TO, { maxRounds: 0 })).rejects.toMatchObject({ code: "SDK_CONFIG_INVALID" });
  });
});
