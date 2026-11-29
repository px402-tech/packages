import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { encodeBase58 } from "@px402-tech/types";
import { createEd25519Identity } from "../src/derive";
import { AgentError } from "../src/errors";
import { createProfileKey, profileAddresses } from "../src/profile";
import { readKeyFile } from "../src/store";

const home = mkdtempSync(join(tmpdir(), "px402-test-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const PASS = "correct horse battery staple";
const FAST = 2 ** 12; // production uses 2^17

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

describe("encrypted key file", () => {
  test("init writes a 0600 file in a 0700 directory and returns the public addresses", async () => {
    const created = await createProfileKey({ home, profile: "p1", kind: "agent", passphrase: PASS, scryptN: FAST });
    expect(statSync(created.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "p1")).mode & 0o777).toBe(0o700);
    expect(created.address.length).toBeGreaterThanOrEqual(32);
    expect(await profileAddresses({ home, profile: "p1", kind: "agent", passphrase: PASS })).toEqual({
      address: created.address,
      shieldedAddress: created.shieldedAddress,
    });
  });

  test("the derivation signature, the seed and the passphrase are nowhere in the profile directory", async () => {
    const created = await createProfileKey({ home, profile: "scan", kind: "agent", passphrase: PASS, scryptN: FAST });
    const opened = readKeyFile({ home, profile: "scan", kind: "agent", passphrase: PASS });
    const identity = await createEd25519Identity(new Uint8Array(opened.secretSeed));
    const signature = await identity.signDerivation();
    const needles = (bytes: Uint8Array): Buffer[] => {
      const b = Buffer.from(bytes);
      return [
        b,
        Buffer.from(b.toString("hex")),
        Buffer.from(b.toString("base64")),
        Buffer.from(b.toString("base64url")),
        Buffer.from(encodeBase58(bytes)),
      ];
    };
    const secrets = [...needles(signature), ...needles(opened.secretSeed), Buffer.from(PASS)];
    const files = filesUnder(join(home, "scan"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(file);
      for (const needle of secrets) expect(content.includes(needle)).toBe(false);
    }
    // And the file does hold the public address, so a scan that finds nothing is not scanning nothing.
    expect(readFileSync(created.path, "utf8")).toContain(created.address);
  });

  test("a wrong passphrase is SDK_WRONG_PASSPHRASE", async () => {
    await createProfileKey({ home, profile: "p2", kind: "agent", passphrase: PASS, scryptN: FAST });
    expect(() => readKeyFile({ home, profile: "p2", kind: "agent", passphrase: "not the right one" })).toThrow(
      expect.objectContaining({ code: "SDK_WRONG_PASSPHRASE" }),
    );
  });

  test("an existing key is never overwritten", async () => {
    await createProfileKey({ home, profile: "p3", kind: "agent", passphrase: PASS, scryptN: FAST });
    const before = readFileSync(join(home, "p3", "key.json"), "utf8");
    await expect(createProfileKey({ home, profile: "p3", kind: "agent", passphrase: PASS, scryptN: FAST })).rejects.toMatchObject({
      code: "SDK_PROFILE_EXISTS",
    });
    expect(readFileSync(join(home, "p3", "key.json"), "utf8")).toBe(before);
  });

  test("a missing profile is SDK_PROFILE_NOT_FOUND, and an owner key is not an agent key", async () => {
    expect(() => readKeyFile({ home, profile: "nope", kind: "agent", passphrase: PASS })).toThrow(
      expect.objectContaining({ code: "SDK_PROFILE_NOT_FOUND" }),
    );
    await createProfileKey({ home, profile: "p4", kind: "owner", passphrase: PASS, scryptN: FAST });
    expect(() => readKeyFile({ home, profile: "p4", kind: "agent", passphrase: PASS })).toThrow(AgentError);
  });

  test("the file is bound to its address: relabeling it fails authentication", async () => {
    const created = await createProfileKey({ home, profile: "p5", kind: "agent", passphrase: PASS, scryptN: FAST });
    const path = created.path;
    const file = JSON.parse(readFileSync(path, "utf8")) as { address: string };
    const other = await createProfileKey({ home, profile: "p6", kind: "agent", passphrase: PASS, scryptN: FAST });
    file.address = other.address;
    rmSync(path);
    await Bun.write(path, JSON.stringify(file));
    expect(() => readKeyFile({ home, profile: "p5", kind: "agent", passphrase: PASS })).toThrow(
      expect.objectContaining({ code: "SDK_WRONG_PASSPHRASE" }),
    );
  });
});
