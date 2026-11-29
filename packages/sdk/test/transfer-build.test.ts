// buildWhenFundsLand: a transfer built while notes of this wallet are held by its own other transfers.
import { describe, expect, test } from "bun:test";
import { AgentError } from "../src/errors";
import { buildWhenFundsLand } from "../src/transfer-build";

/** The shape the Rings SDK throws: WALLET_BUILD_TRANSFER <- WALLET_CREATE_TRANSFER <- WALLET_INSUFFICIENT_BALANCE. */
const insufficient = (): Error => {
  const inner = Object.assign(new Error("WALLET_INSUFFICIENT_BALANCE"), { code: "WALLET_INSUFFICIENT_BALANCE" });
  const mid = Object.assign(new Error("WALLET_CREATE_TRANSFER", { cause: inner }), { code: "WALLET_CREATE_TRANSFER" });
  return Object.assign(new Error("WALLET_BUILD_TRANSFER", { cause: mid }), { code: "WALLET_BUILD_TRANSFER" });
};

/** A build that answers from a script, recording the requireSlot of each call. */
function scripted(answers: ("ok" | "short" | Error)[]) {
  const slots: (bigint | undefined)[] = [];
  const build = async (requireSlot?: bigint) => {
    slots.push(requireSlot);
    const next = answers.shift();
    if (next === "ok") return "tx";
    if (next === "short") throw insufficient();
    throw next ?? new Error("no answer scripted");
  };
  return { build, slots };
}

const flying = (...slots: (bigint | undefined)[]) => new Set(slots.map((s) => Promise.resolve(s)));
const codeOf = (e: unknown): string => (e as { code: string }).code;
const covers = () => true;
const short = () => false;
const none = (): bigint | undefined => undefined;

describe("buildWhenFundsLand", () => {
  test("every build syncs at least to the last slot this wallet landed a transfer in", async () => {
    const s = scripted(["short", "ok"]);
    expect(await buildWhenFundsLand({ build: s.build, lastLandedSlot: () => 50n, inFlight: flying(42n), balanceCovers: covers })).toBe(
      "tx",
    );
    // The first build is synced to 50 already; the second to the later of 50 and the in-flight 42.
    expect(s.slots).toEqual([50n, 50n]);
  });

  test("a build that succeeds is not retried", async () => {
    const s = scripted(["ok"]);
    expect(await buildWhenFundsLand({ build: s.build, lastLandedSlot: none, inFlight: flying(9n), balanceCovers: covers })).toBe("tx");
    expect(s.slots).toEqual([undefined]);
  });

  test("held by landing transfers: waits for all of them, then builds once synced to the latest slot", async () => {
    const s = scripted(["short", "ok"]);
    let land!: (slot: bigint) => void;
    const slow = new Promise<bigint | undefined>((r) => (land = r));
    const inFlight = new Set([Promise.resolve<bigint | undefined>(40n), slow, Promise.resolve<bigint | undefined>(undefined)]);
    const built = buildWhenFundsLand({ build: s.build, lastLandedSlot: none, inFlight, balanceCovers: covers });
    await Bun.sleep(5);
    expect(s.slots).toEqual([undefined]); // still waiting for the slow one
    land(42n);
    expect(await built).toBe("tx");
    expect(s.slots).toEqual([undefined, 42n]);
  });

  test("still held after the wait: SDK_WALLET_BUSY, keeping the Rings error as its cause", async () => {
    const s = scripted(["short", "short"]);
    const e = await buildWhenFundsLand({ build: s.build, lastLandedSlot: none, inFlight: flying(7n), balanceCovers: covers }).catch(
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(AgentError);
    expect(codeOf(e)).toBe("SDK_WALLET_BUSY");
    expect(codeOf((e as AgentError).cause)).toBe("WALLET_BUILD_TRANSFER");
    expect(s.slots).toEqual([undefined, 7n]);
  });

  test("held with nothing in flight (a failed send's lease): SDK_WALLET_BUSY at once, no second build", async () => {
    const s = scripted(["short"]);
    const e = await buildWhenFundsLand({ build: s.build, lastLandedSlot: none, inFlight: new Set(), balanceCovers: covers }).catch(
      (x: unknown) => x,
    );
    expect(codeOf(e)).toBe("SDK_WALLET_BUSY");
    expect(s.slots).toEqual([undefined]);
  });

  test("a shortfall the balance does not cover is real: thrown unchanged, without waiting, even with transfers in flight", async () => {
    const s = scripted(["short"]);
    const never = new Set([new Promise<bigint | undefined>(() => undefined)]);
    const e = await buildWhenFundsLand({ build: s.build, lastLandedSlot: none, inFlight: never, balanceCovers: short }).catch(
      (x: unknown) => x,
    );
    expect(codeOf(e)).toBe("WALLET_BUILD_TRANSFER");
    expect(s.slots).toEqual([undefined]);
  });

  test("short after the wait and the balance no longer covers it: the real error, not busy", async () => {
    const s = scripted(["short", "short"]);
    let balance = 20n;
    const e = await buildWhenFundsLand({
      lastLandedSlot: none,
      build: async (slot) => {
        if (slot !== undefined) balance = 5n; // the landed transfer spent more than the change left
        return s.build(slot);
      },
      inFlight: flying(3n),
      balanceCovers: () => balance >= 10n,
    }).catch((x: unknown) => x);
    expect(codeOf(e)).toBe("WALLET_BUILD_TRANSFER");
  });

  test("any other build error is thrown unchanged, without waiting", async () => {
    const other = Object.assign(new Error("WALLET_TOO_MANY_INPUTS"), { code: "WALLET_TOO_MANY_INPUTS" });
    const s = scripted([other]);
    const never = new Set([new Promise<bigint | undefined>(() => undefined)]);
    expect(
      await buildWhenFundsLand({ build: s.build, lastLandedSlot: none, inFlight: never, balanceCovers: covers }).catch((x: unknown) => x),
    ).toBe(other);
    expect(s.slots).toEqual([undefined]);
  });

  test("an abort during the wait stops it at once, with no second build", async () => {
    const s = scripted(["short", "ok"]);
    const never = new Set([new Promise<bigint | undefined>(() => undefined)]);
    const stop = new AbortController();
    const built = buildWhenFundsLand({ build: s.build, lastLandedSlot: none, inFlight: never, balanceCovers: covers, signal: stop.signal });
    await Bun.sleep(5);
    stop.abort(new Error("deadline"));
    expect(((await built.catch((x: unknown) => x)) as Error).message).toBe("deadline");
    expect(s.slots).toEqual([undefined]);
  });
});
