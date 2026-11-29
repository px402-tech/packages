// file: packages/sdk/src/errors.ts
// Local errors, never sent to a provider. Some codes only exist on the agent machine.
import type { SdkErrorCode } from "@px402-tech/types";

export type AgentErrorCode =
  | SdkErrorCode
  | "SDK_CONFIG_INVALID"
  | "SDK_WRONG_PASSPHRASE"
  | "SDK_PROFILE_EXISTS"
  | "SDK_PROFILE_NOT_FOUND"
  | "SDK_DERIVATION_INPUT_REFUSED"
  | "SDK_WALLET_CLOSED"
  | "SDK_INVALID_AMOUNT"
  | "SDK_TX_FAILED"
  | "SDK_NOT_IMPLEMENTED"
  | "SDK_UNSUPPORTED_REQUIREMENT"
  | "SDK_CLAIM_FAILED"
  | "SDK_SIGNATURE_INVALID"
  | "SDK_WALLET_BUSY"
  // Hosted mode (hosted.ts): no local wallet, the connector's OAuth grant only.
  | "SDK_HOSTED_SIGNED_OUT"
  | "SDK_HOSTED_SIGNIN_FAILED"
  | "SDK_HOSTED_TOOL_FAILED";

export class AgentError extends Error {
  readonly code: AgentErrorCode;
  constructor(code: AgentErrorCode, message: string, opts: { cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "AgentError";
    this.code = code;
  }
}

/** Maps the Rings SDK's own error codes onto SDK_* codes; anything else is returned unchanged. */
export function mapSprError(e: unknown): unknown {
  const code = (e as { code?: unknown } | null)?.code;
  const cause = (e as { cause?: unknown } | null)?.cause;
  const text = [code, (cause as { code?: unknown } | null)?.code].filter((c): c is string => typeof c === "string").join(" ");
  if (text.includes("WALLET_TOO_MANY_INPUTS"))
    return new AgentError("SDK_TOO_MANY_INPUTS", "too many UTXOs for one transaction; run `px402 merge` first", { cause: e });
  if (text.includes("WALLET_RECIPIENT_NOT_REGISTERED"))
    return new AgentError("SDK_RECIPIENT_NOT_REGISTERED", "recipient is not registered; pay by shielded address", { cause: e });
  if (text.includes("WALLET_SPLIT_NOT_DIVISIBLE"))
    return new AgentError(
      "SDK_INVALID_AMOUNT",
      "the amount being split is not divisible by that many parts; choose a count that divides it evenly",
      { cause: e },
    );
  return e;
}
