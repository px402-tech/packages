// file: packages/sdk/test/turnkey-identity.test.ts
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { generateTurnkeyApiKey, stampTurnkeyRequest } from "@px402-tech/types";
import { KeyFileSchema, readKeyFile } from "../src/store";
import { importTurnkeyIdentity, openTurnkeyIdentity, readTurnkeyIdentityInfo, turnkeyInfoPath } from "../src/turnkey-identity";

const home = mkdtempSync(join(tmpdir(), "px402-tk-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const PASS = "correct horse battery staple";
const FAST = 2 ** 12;
const SUB_ORG = "aaaaaaaa-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";

describe("Turnkey identity storage", () => {
  test("import seals the scalar, writes a public 0600 file, and open gives a key that stamps as that public key", async () => {
    const { key, privateHex } = await generateTurnkeyApiKey();
    const created = await importTurnkeyIdentity({
      home,
      profile: "t1",
      subOrgId: SUB_ORG,
      userId: USER,
      publicKeyHex: key.publicKey,
      privateKeyHex: privateHex,
      passphrase: PASS,
      scryptN: FAST,
    });
    expect(created.path).toBe(join(home, "t1", "turnkey-key.json"));
    for (const path of [created.path, turnkeyInfoPath(home, "t1")]) expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "t1")).mode & 0o777).toBe(0o700);

    const sealed = KeyFileSchema.parse(JSON.parse(readFileSync(created.path, "utf8")));
    expect(sealed.kind).toBe("turnkey");
    expect(sealed.address).toBe(key.publicKey);
    expect(readFileSync(created.path, "utf8")).not.toContain(privateHex);
    expect(JSON.parse(readFileSync(turnkeyInfoPath(home, "t1"), "utf8"))).toEqual({
      v: 1,
      subOrgId: SUB_ORG,
      userId: USER,
      publicKey: key.publicKey,
    });
    expect(readTurnkeyIdentityInfo({ home, profile: "t1" })).toEqual({ subOrgId: SUB_ORG, userId: USER, publicKey: key.publicKey });

    const opened = await openTurnkeyIdentity({ home, profile: "t1", passphrase: PASS });
    expect(opened.subOrgId).toBe(SUB_ORG);
    expect(opened.userId).toBe(USER);
    const stamp = JSON.parse(Buffer.from(await stampTurnkeyRequest("{}", opened.key), "base64url").toString()) as { publicKey: string };
    expect(stamp.publicKey).toBe(key.publicKey);
    expect(readKeyFile({ home, profile: "t1", kind: "turnkey", passphrase: PASS }).secretSeed).toEqual(
      Uint8Array.from(Buffer.from(privateHex, "hex")),
    );
  });

  test("refuses a wrong pair, non-uuid ids and a second import, writing nothing for the refused ones", async () => {
    const a = await generateTurnkeyApiKey();
    const b = await generateTurnkeyApiKey();
    const base = { home, subOrgId: SUB_ORG, userId: USER, passphrase: PASS, scryptN: FAST };
    await expect(
      importTurnkeyIdentity({ ...base, profile: "t2", publicKeyHex: a.key.publicKey, privateKeyHex: b.privateHex }),
    ).rejects.toMatchObject({ code: "SDK_CONFIG_INVALID" });
    await expect(
      importTurnkeyIdentity({
        ...base,
        profile: "t2",
        subOrgId: SUB_ORG.toUpperCase(),
        publicKeyHex: a.key.publicKey,
        privateKeyHex: a.privateHex,
      }),
    ).rejects.toMatchObject({ code: "SDK_CONFIG_INVALID" });
    expect(() => readTurnkeyIdentityInfo({ home, profile: "t2" })).toThrow("px402 identity init --import");

    await importTurnkeyIdentity({ ...base, profile: "t3", publicKeyHex: a.key.publicKey, privateKeyHex: a.privateHex });
    await expect(
      importTurnkeyIdentity({ ...base, profile: "t3", publicKeyHex: b.key.publicKey, privateKeyHex: b.privateHex }),
    ).rejects.toMatchObject({ code: "SDK_PROFILE_EXISTS" });
    expect(readTurnkeyIdentityInfo({ home, profile: "t3" }).publicKey).toBe(a.key.publicKey);
  });

  test("open refuses a wrong passphrase and a public file that names another key", async () => {
    const a = await generateTurnkeyApiKey();
    const other = await generateTurnkeyApiKey();
    await importTurnkeyIdentity({
      home,
      profile: "t4",
      subOrgId: SUB_ORG,
      userId: USER,
      publicKeyHex: a.key.publicKey,
      privateKeyHex: a.privateHex,
      passphrase: PASS,
      scryptN: FAST,
    });
    await expect(openTurnkeyIdentity({ home, profile: "t4", passphrase: "not the passphrase" })).rejects.toMatchObject({
      code: "SDK_WRONG_PASSPHRASE",
    });
    writeFileSync(turnkeyInfoPath(home, "t4"), JSON.stringify({ v: 1, subOrgId: SUB_ORG, userId: USER, publicKey: other.key.publicKey }));
    await expect(openTurnkeyIdentity({ home, profile: "t4", passphrase: PASS })).rejects.toThrow("belongs to another Turnkey key");
  });
});
