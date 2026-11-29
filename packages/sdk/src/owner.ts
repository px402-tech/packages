// file: packages/sdk/src/owner.ts
// Owner profile: `px402 owner init` creates the receiver key on the owner's machine, and
// `px402 owner export-seed --to <import-public-key>` encrypts the receiver's Rings derivation seed to the one-time
// import key the px402 operator shows. The spend key never leaves this machine; only the
// derivation signature (viewing and nullifier capability, no spend authority) is exported.
//   key  = HKDF-SHA256(ECDH(ephemeral, import), salt = ephemeralPublic || importPublic, info = "px402/seed-import/v1")
//   data = AES-256-GCM(key, iv, aad = importPublic), plaintext JSON { walletAddress, shieldedAddress, seed }
// The server half shares this format with this file and nothing else.
// For a provider whose receiver wallet lives in its Turnkey sub-org, `px402 provider receiver import` has Turnkey
// raw-sign the derivation message instead (turnkeySolanaAccount, turnkeyDerivationSeed) and seals the same file.
import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { LocalShieldedKeys } from "@heliuslabs/spr";
import { ed25519DerivationMessage } from "@heliuslabs/spr/keypair";
import { address } from "@solana/kit";
import { activityResultField, decodeBase58, encodeBase58, fingerprintOfBytes, turnkeyCall, type Fingerprint } from "@px402-tech/types";
import { createEd25519Identity, ensureSprReady, type Addresses } from "./derive";
import { AgentError } from "./errors";
import { createProfileKey, profileAddresses, type CreatedProfile } from "./profile";
import { readKeyFile } from "./store";
import type { TurnkeyIdentity } from "./turnkey-identity";

export const SEED_IMPORT_INFO = "px402/seed-import/v1";

export interface SeedExportFile {
  readonly v: 1;
  readonly epk: string;
  readonly iv: string;
  readonly ct: string;
}

export interface OwnerLocation {
  readonly home: string;
  readonly profile: string;
}

export type OwnerInitResult = CreatedProfile;

export const ownerInit = (input: OwnerLocation & { passphrase: string; scryptN?: number }): Promise<OwnerInitResult> =>
  createProfileKey({ ...input, kind: "owner" });

export const ownerAddresses = (input: OwnerLocation & { passphrase: string }): Promise<Addresses> =>
  profileAddresses({ ...input, kind: "owner" });

/** 32 raw bytes as base64url, the form `--prepare` prints. */
export function parseImportPublicKey(text: string): Buffer {
  const raw = Buffer.from(text.trim(), "base64url");
  if (raw.length !== 32 || raw.toString("base64url") !== text.trim())
    throw new AgentError("SDK_CONFIG_INVALID", "the import public key must be 32 bytes as base64url (43 characters)");
  return raw;
}

/** What the owner compares against the server's screen before exporting. */
export function importKeyFingerprint(importPublicKey: string): Promise<Fingerprint> {
  return fingerprintOfBytes(new Uint8Array(parseImportPublicKey(importPublicKey)));
}

export async function exportSeed(input: OwnerLocation & { passphrase: string; importPublicKey: string }): Promise<SeedExportFile> {
  parseImportPublicKey(input.importPublicKey); // refuse a bad key before the passphrase opens anything
  const opened = readKeyFile({ home: input.home, profile: input.profile, kind: "owner", passphrase: input.passphrase });
  let derivationSeed: Uint8Array;
  let identity: Awaited<ReturnType<typeof createEd25519Identity>>;
  try {
    await ensureSprReady();
    identity = await createEd25519Identity(opened.secretSeed);
    derivationSeed = await identity.signDerivation();
  } finally {
    opened.secretSeed.fill(0); // also when the SDK fails to initialise or the identity cannot be built
  }
  try {
    const keys = LocalShieldedKeys.fromDerivationSeed({ solanaPublicKey: identity.address, derivationSeed });
    return encryptSeedExport({
      walletAddress: identity.address,
      shieldedAddress: encodeBase58(keys.address().toBytes()),
      derivationSeed,
      importPublicKey: input.importPublicKey,
    });
  } finally {
    derivationSeed.fill(0);
  }
}

/**
 * Seals a derivation seed to a one-time import key. Shared by `owner export-seed` (local key) and `provider receiver
 * import` (Turnkey-held key). The caller owns and zeroizes `derivationSeed`; the plaintext copy is zeroized here.
 */
export function encryptSeedExport(input: {
  walletAddress: string;
  shieldedAddress: string;
  derivationSeed: Uint8Array;
  importPublicKey: string;
}): SeedExportFile {
  const importPublic = parseImportPublicKey(input.importPublicKey);
  const plaintext = Buffer.from(
    JSON.stringify({
      walletAddress: input.walletAddress,
      shieldedAddress: input.shieldedAddress,
      seed: Buffer.from(input.derivationSeed).toString("base64"),
    }),
  );
  try {
    const ephemeral = generateKeyPairSync("x25519");
    const epk = Buffer.from(ephemeral.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const peer = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: importPublic.toString("base64url") }, format: "jwk" });
    const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: peer });
    const key = Buffer.from(hkdfSync("sha256", shared, Buffer.concat([epk, importPublic]), SEED_IMPORT_INFO, 32));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(importPublic);
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    key.fill(0);
    return { v: 1, epk: epk.toString("base64url"), iv: iv.toString("base64url"), ct: ct.toString("base64url") };
  } finally {
    plaintext.fill(0);
  }
}

/** The first Solana account of a wallet, as Turnkey's default Solana wallet creates it. */
export const SOLANA_ACCOUNT_PATH = "m/44'/501'/0'/0'";

export interface TurnkeyAccess {
  readonly identity: TurnkeyIdentity;
  readonly turnkeyUrl: string;
  readonly fetch?: typeof fetch;
}

const turnkey = (t: TurnkeyAccess, path: string, body: unknown): Promise<unknown> =>
  turnkeyCall({ baseUrl: t.turnkeyUrl, path, body, key: t.identity.key, ...(t.fetch === undefined ? {} : { fetch: t.fetch }) });

const listOf = (v: unknown, field: string): readonly Record<string, unknown>[] => {
  const items = v !== null && typeof v === "object" ? (v as Record<string, unknown>)[field] : undefined;
  return Array.isArray(items) ? items.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object") : [];
};

/** The address at m/44'/501'/0'/0' of the sub-org's first wallet that has one, read with the CLI's own key. */
export async function turnkeySolanaAccount(t: TurnkeyAccess): Promise<string> {
  const organizationId = t.identity.subOrgId;
  for (const wallet of listOf(await turnkey(t, "/public/v1/query/list_wallets", { organizationId }), "wallets")) {
    if (typeof wallet["walletId"] !== "string") continue;
    const accounts = listOf(
      await turnkey(t, "/public/v1/query/list_wallet_accounts", { organizationId, walletId: wallet["walletId"] }),
      "accounts",
    );
    const hit = accounts.find((a) => a["path"] === SOLANA_ACCOUNT_PATH && a["addressFormat"] === "ADDRESS_FORMAT_SOLANA");
    if (typeof hit?.["address"] === "string") return hit["address"];
  }
  throw new AgentError("SDK_CONFIG_INVALID", `no Solana account at ${SOLANA_ACCOUNT_PATH} in Turnkey sub-org ${organizationId}`);
}

/**
 * Has Turnkey sign ed25519DerivationMessage(wallet) and returns r||s, the 64 byte Rings derivation seed. The signature
 * is checked against the wallet before it is returned, so a wrong account or a malformed result never becomes a
 * receiver key. The caller zeroizes the result. The signature also stays in the sub-org's Turnkey activity log.
 */
export async function turnkeyDerivationSeed(t: TurnkeyAccess, walletAddress: string): Promise<Uint8Array> {
  const publicKey = decodeBase58(walletAddress);
  if (publicKey === null || publicKey.length !== 32)
    throw new AgentError("SDK_CONFIG_INVALID", "the receiver wallet is not a Solana address");
  const message = Uint8Array.from(ed25519DerivationMessage(publicKey as never) as Uint8Array);
  const res = await turnkey(t, "/public/v1/submit/sign_raw_payload", {
    type: "ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2",
    timestampMs: String(Date.now()),
    organizationId: t.identity.subOrgId,
    parameters: {
      signWith: walletAddress,
      payload: Buffer.from(message).toString("hex"),
      encoding: "PAYLOAD_ENCODING_HEXADECIMAL",
      hashFunction: "HASH_FUNCTION_NOT_APPLICABLE",
    },
  });
  const r = activityResultField(res, "signRawPayloadResult", "r");
  const s = activityResultField(res, "signRawPayloadResult", "s");
  if (typeof r !== "string" || typeof s !== "string" || !/^[0-9a-fA-F]{64}$/.test(r) || !/^[0-9a-fA-F]{64}$/.test(s))
    throw new AgentError("SDK_CONFIG_INVALID", "Turnkey returned no Ed25519 signature for the derivation message");
  const seed = Uint8Array.from(Buffer.from(`${r}${s}`, "hex"));
  const verifyKey = await crypto.subtle.importKey("raw", Uint8Array.from(publicKey), { name: "Ed25519" }, false, ["verify"]);
  if (!(await crypto.subtle.verify({ name: "Ed25519" }, verifyKey, seed, message))) {
    seed.fill(0);
    throw new AgentError("SDK_CONFIG_INVALID", "the Turnkey signature does not verify for this wallet");
  }
  return seed;
}

/** Seals a Turnkey-held receiver's seed to the server's import key. The seed is zeroized before this returns. */
export async function exportTurnkeySeed(
  t: TurnkeyAccess,
  input: { walletAddress: string; importPublicKey: string },
): Promise<{ file: SeedExportFile; shieldedAddress: string }> {
  parseImportPublicKey(input.importPublicKey);
  const derivationSeed = await turnkeyDerivationSeed(t, input.walletAddress);
  try {
    await ensureSprReady();
    const keys = LocalShieldedKeys.fromDerivationSeed({ solanaPublicKey: address(input.walletAddress), derivationSeed });
    const shieldedAddress = encodeBase58(keys.address().toBytes());
    return { file: encryptSeedExport({ ...input, shieldedAddress, derivationSeed }), shieldedAddress };
  } finally {
    derivationSeed.fill(0);
  }
}
