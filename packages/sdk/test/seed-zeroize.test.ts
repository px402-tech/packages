// KEY-5: the spend seed read from the key file is zeroized on every path out of openAgentWallet and exportSeed, also
// when client creation or derivation throws. The seed buffer is captured through a spy on the key file reader.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { exportSeed } from "../src/owner";
import { createProfileKey } from "../src/profile";
import * as derive from "../src/derive";
import * as store from "../src/store";
import { loadWalletConfig } from "../src/config";
import { openAgentWallet } from "../src/wallet";

const home = mkdtempSync(join(tmpdir(), "px402-zeroize-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const PASS = "passphrase for the zeroize tests";

let captured: Uint8Array | undefined;
const spy = () => {
  const real = store.readKeyFile;
  return spyOn(store, "readKeyFile").mockImplementation((input) => {
    const opened = real(input);
    captured = opened.secretSeed;
    return opened;
  });
};
afterEach(() => {
  captured = undefined;
});

describe("KEY-5", () => {
  test("openAgentWallet zeroizes the seed when the SDK client cannot be created", async () => {
    await createProfileKey({ home, profile: "agent", kind: "agent", passphrase: PASS, scryptN: 2 ** 12 });
    const reader = spy();
    try {
      // An RPC URL the client cannot parse makes createSprClient throw before any derivation.
      const config = loadWalletConfig({
        PX402_HOME: home,
        PX402_PROFILE: "agent",
        PX402_NETWORK: "devnet",
        PX402_HELIUS_RPC_URL: "http://127.0.0.1:1/",
        PX402_INDEXER_URL: "http://127.0.0.1:1/",
        PX402_PROVER_URL: "http://127.0.0.1:1/",
        PX402_PASSPHRASE: PASS,
      });
      await expect(openAgentWallet({ config: { ...config, PX402_HELIUS_RPC_URL: "not a url" }, passphrase: PASS })).rejects.toBeDefined();
      expect(captured).toBeDefined();
      expect([...(captured ?? [1])].every((b) => b === 0)).toBe(true);
    } finally {
      reader.mockRestore();
    }
  });

  test("exportSeed zeroizes the seed when building the identity throws", async () => {
    await createProfileKey({ home, profile: "owner", kind: "owner", passphrase: PASS, scryptN: 2 ** 12 });
    const reader = spy();
    const identity = spyOn(derive, "createEd25519Identity").mockRejectedValue(new Error("identity failed"));
    try {
      const importKey = Buffer.alloc(32, 5).toString("base64url");
      await expect(exportSeed({ home, profile: "owner", passphrase: PASS, importPublicKey: importKey })).rejects.toThrow("identity failed");
      expect(captured).toBeDefined();
      expect([...(captured ?? [1])].every((b) => b === 0)).toBe(true);
    } finally {
      identity.mockRestore();
      reader.mockRestore();
    }
  });
});
