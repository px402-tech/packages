// file: packages/sdk/src/transfer-build.ts
// Building a private transfer while notes of this wallet are held. The Rings wallet reserves a transfer's input notes
// when it builds it and keeps them for a 120 s lease, freed early only once a sync sees the transaction land; the
// change of that transaction is not spendable before then either. So with one note (a funded agent that never split),
// a second transfer built in that window finds nothing to spend and fails WALLET_INSUFFICIENT_BALANCE although the
// balance covers it. A failed send leaves the same hold until the lease runs out.
import { AgentError } from "./errors";

const INSUFFICIENT = "WALLET_INSUFFICIENT_BALANCE";

/** The Rings SDK wraps it: WALLET_BUILD_TRANSFER <- WALLET_CREATE_TRANSFER <- WALLET_INSUFFICIENT_BALANCE. */
function isInsufficient(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur !== null && cur !== undefined && depth < 8; depth++) {
    if ((cur as { code?: unknown }).code === INSUFFICIENT) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export interface BuildWhenFundsLandOptions<T> {
  /** One build, synced first (up to `requireSlot` when given). */
  readonly build: (requireSlot?: bigint) => Promise<T>;
  /** This wallet's transfers not yet confirmed, each resolving to its landing slot (undefined when it failed). */
  readonly inFlight: ReadonlySet<Promise<bigint | undefined>>;
  /**
   * The latest slot a transfer of this wallet landed in. Every build syncs at least that far: a confirmed transfer
   * leaves `inFlight` before the indexer has it, and a sync behind it would still see its note unspent and held.
   */
  readonly lastLandedSlot: () => bigint | undefined;
  /** Whether the spendable unspent balance, held notes included, covers the amount: then a shortfall is a hold. */
  readonly balanceCovers: () => boolean;
  /** Stops the wait and the second build: the caller's deadline or revoke, before anything is signed. */
  readonly signal?: AbortSignal | undefined;
}

const busy = (cause: unknown): AgentError =>
  new AgentError("SDK_WALLET_BUSY", "another payment of this wallet holds its funds until it lands; retry shortly", { cause });

const later = (a: bigint | undefined, b: bigint | undefined): bigint | undefined =>
  a === undefined ? b : b === undefined ? a : a > b ? a : b;

/** Resolves with the latest slot among the in-flight transfers once all have settled; rejects when `signal` aborts. */
function landed(inFlight: ReadonlySet<Promise<bigint | undefined>>, signal: AbortSignal | undefined): Promise<bigint | undefined> {
  const all = Promise.allSettled(inFlight).then((results) => {
    let slot: bigint | undefined;
    for (const r of results) if (r.status === "fulfilled") slot = later(slot, r.value);
    return slot;
  });
  if (signal === undefined) return all;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    void all.then((slot) => {
      signal.removeEventListener("abort", stop);
      resolve(slot);
    });
  });
}

/**
 * Builds once, synced at least to the last slot this wallet landed a transfer in. A shortfall the balance covers is a
 * hold, not a lack of funds: with transfers of this wallet in flight, wait for them and build once more synced to the
 * latest slot they landed in, so their spent inputs and their change are both seen. Still held after that (another
 * caller took the change first, or a failed send's lease has not run out): SDK_WALLET_BUSY, which a caller may retry.
 * A shortfall the balance does not cover is thrown unchanged.
 */
export async function buildWhenFundsLand<T>(o: BuildWhenFundsLandOptions<T>): Promise<T> {
  try {
    return await o.build(o.lastLandedSlot());
  } catch (e) {
    if (!isInsufficient(e) || !o.balanceCovers()) throw e;
    if (o.inFlight.size === 0) throw busy(e);
  }
  const slot = later(await landed(o.inFlight, o.signal), o.lastLandedSlot());
  o.signal?.throwIfAborted();
  try {
    return await o.build(slot);
  } catch (e) {
    if (isInsufficient(e) && o.balanceCovers()) throw busy(e);
    throw e;
  }
}
