import { describe, expect, test } from "bun:test";
import { AgentError, mapSprError } from "../src/errors";

const spr = (code: string, cause?: unknown) => Object.assign(new Error(code), { code, cause });

describe("mapSprError", () => {
  test("maps the Rings SDK codes onto SDK_* codes, also when they sit in the cause chain", () => {
    const tooMany = mapSprError(spr("WALLET_BUILD_TRANSFER", spr("WALLET_TOO_MANY_INPUTS")));
    expect(tooMany).toBeInstanceOf(AgentError);
    expect((tooMany as AgentError).code).toBe("SDK_TOO_MANY_INPUTS");
    expect((mapSprError(spr("WALLET_BUILD_TRANSFER", spr("WALLET_RECIPIENT_NOT_REGISTERED"))) as AgentError).code).toBe(
      "SDK_RECIPIENT_NOT_REGISTERED",
    );
    expect((mapSprError(spr("WALLET_BUILD_SPLIT", spr("WALLET_SPLIT_NOT_DIVISIBLE"))) as AgentError).code).toBe("SDK_INVALID_AMOUNT");
  });
  test("anything else is returned unchanged", () => {
    const other = new Error("network down");
    expect(mapSprError(other)).toBe(other);
  });
});
