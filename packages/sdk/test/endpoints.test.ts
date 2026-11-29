// file: packages/sdk/test/endpoints.test.ts
import { describe, expect, test } from "bun:test";
import { heliusSprUrl, resolveEndpoints } from "../src/config";
import { AgentError } from "../src/errors";

const KEY = "11111111-2222-3333-4444-555555555555";
const base = {
  PX402_NETWORK: "devnet" as const,
  PX402_HELIUS_API_KEY: undefined,
  PX402_HELIUS_RPC_URL: `https://devnet.helius-rpc.com/?api-key=${KEY}`,
  PX402_HELIUS_WS_URL: undefined,
  PX402_INDEXER_URL: undefined,
  PX402_PROVER_URL: undefined,
};

describe("heliusSprUrl", () => {
  test("is the network's helius-rpc host with /v1/spr and the key as a query parameter", () => {
    expect(heliusSprUrl("devnet", KEY)).toBe(`https://devnet.helius-rpc.com/v1/spr?api-key=${KEY}`);
    expect(heliusSprUrl("mainnet", KEY)).toBe(`https://mainnet.helius-rpc.com/v1/spr?api-key=${KEY}`);
  });

  test("encodes the key so it cannot add parameters", () => {
    expect(heliusSprUrl("devnet", "a&b=c")).toBe("https://devnet.helius-rpc.com/v1/spr?api-key=a%26b%3Dc");
  });
});

describe("resolveEndpoints: indexer and prover default to the Helius /v1/spr URL", () => {
  test("the key comes from the RPC URL when PX402_HELIUS_API_KEY is unset, and both services share one URL", () => {
    const e = resolveEndpoints(base);
    expect(e.indexerUrl).toBe(heliusSprUrl("devnet", KEY));
    expect(e.proverUrl).toBe(e.indexerUrl);
  });

  test("PX402_HELIUS_API_KEY wins over the RPC URL's key", () => {
    expect(resolveEndpoints({ ...base, PX402_HELIUS_API_KEY: "own-key" }).indexerUrl).toBe(heliusSprUrl("devnet", "own-key"));
  });

  test("mainnet gets its own host, no longer an error", () => {
    const e = resolveEndpoints({
      ...base,
      PX402_NETWORK: "mainnet",
      PX402_HELIUS_RPC_URL: `https://mainnet.helius-rpc.com/?api-key=${KEY}`,
    });
    expect(e.indexerUrl).toBe(heliusSprUrl("mainnet", KEY));
  });

  test("explicit PX402_INDEXER_URL and PX402_PROVER_URL win", () => {
    const e = resolveEndpoints({ ...base, PX402_INDEXER_URL: "https://indexer.example", PX402_PROVER_URL: "https://prover.example" });
    expect(e).toMatchObject({ indexerUrl: "https://indexer.example", proverUrl: "https://prover.example" });
  });

  test("no key anywhere and no explicit URLs is a config error", () => {
    expect(() => resolveEndpoints({ ...base, PX402_HELIUS_RPC_URL: "https://rpc.example" })).toThrow(AgentError);
  });
});
