// file: packages/sdk/src/withdraw.ts
// withdrawAll moves the whole private balance of one asset to a public address, in rounds. Each
// round reads the balance and withdraws all of it; a balance spread over more notes than one withdrawal can spend
// (SDK_TOO_MANY_INPUTS) is merged first and the round retried. Withdrawals are public on chain.
import { AgentError } from "./errors";
import type { AgentWallet } from "./wallet";

export interface WithdrawAllResult {
  readonly movedBase: bigint;
  /** What was still private when the rounds ran out; anything but 0n is a partial withdraw the caller must report. */
  readonly remainingBase: bigint;
  /** Every transaction sent, merges included, in order. */
  readonly signatures: string[];
  /**
   * Set when a round failed after funds had moved and the balance could not be read afterwards either: remainingBase is
   * then the last balance read less what moved since, not a fresh read. The caller reports it as partial.
   */
  readonly unconfirmed?: true;
}

const DEFAULT_ROUNDS = 6;

/**
 * An error before anything moved (SDK_TOO_MANY_INPUTS aside, which merges) propagates as it is. An error after funds
 * moved does not: the result says what moved, so the caller can report and audit a real movement instead of a plain
 * failure. The balance is read once more for what is left.
 */
export async function withdrawAll(
  wallet: AgentWallet,
  to: string,
  opts: { asset?: string; maxRounds?: number } = {},
): Promise<WithdrawAllResult> {
  const rounds = opts.maxRounds ?? DEFAULT_ROUNDS;
  if (!Number.isInteger(rounds) || rounds < 1) throw new AgentError("SDK_CONFIG_INVALID", "maxRounds must be a positive integer");
  const asset = opts.asset === undefined ? {} : { asset: opts.asset };
  const signatures: string[] = [];
  let movedBase = 0n;
  /** The last balance read, less what moved after it. */
  let lastKnown = 0n;
  for (let round = 0; ; round++) {
    try {
      const { privateBase } = await wallet.balance(opts.asset);
      lastKnown = privateBase;
      if (privateBase === 0n || round === rounds) return { movedBase, remainingBase: privateBase, signatures };
      try {
        const sent = await wallet.withdraw(to, privateBase, asset);
        signatures.push(sent.signature);
        movedBase += privateBase;
        lastKnown = 0n;
      } catch (e) {
        if (!(e instanceof AgentError && e.code === "SDK_TOO_MANY_INPUTS")) throw e;
        signatures.push((await wallet.merge(asset)).signature);
      }
    } catch (e) {
      if (movedBase === 0n) throw e;
      const after = await wallet.balance(opts.asset).then(
        (b) => b.privateBase,
        () => undefined,
      );
      if (after === undefined) return { movedBase, remainingBase: lastKnown, signatures, unconfirmed: true };
      // A withdrawal that threw after it landed (a confirmation timeout, say) shows only here, without its signature.
      return { movedBase: movedBase + (after < lastKnown ? lastKnown - after : 0n), remainingBase: after, signatures };
    }
  }
}
