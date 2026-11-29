// file: packages/sdk/src/store.ts
// Encrypted key file under PX402_HOME/<profile>/: scrypt from the passphrase, AES-256-GCM, mode 0600
// in a 0700 directory. Each file holds one 32 byte secret: an Ed25519 seed (agent, owner) or a Turnkey API key's P-256
// scalar (turnkey). The Rings derivation signature is recomputed in memory on every open and is never written
// here or anywhere else.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { AgentError } from "./errors";

export type KeyKind = "agent" | "owner" | "turnkey";

const SCRYPT_R = 8;
const SCRYPT_P = 1;
export const DEFAULT_SCRYPT_N = 2 ** 17; // 128 MiB, the usual interactive floor
const MIN_SCRYPT_N = 2 ** 12;
const MAX_SCRYPT_N = 2 ** 20;

const b64 = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/);

export const KeyFileSchema = z.strictObject({
  v: z.literal(1),
  kind: z.enum(["agent", "owner", "turnkey"]),
  /** Public Solana address, or the compressed P-256 key for a turnkey file; also part of the AAD, so a file cannot be relabeled. */
  address: z.union([z.string().min(32).max(44), z.string().regex(/^0[23][0-9a-f]{64}$/)]),
  kdf: z.strictObject({
    name: z.literal("scrypt"),
    n: z.number().int().min(MIN_SCRYPT_N).max(MAX_SCRYPT_N),
    r: z.literal(SCRYPT_R),
    p: z.literal(SCRYPT_P),
    salt: b64,
  }),
  iv: b64,
  ct: b64, // ciphertext || tag
});
export type KeyFile = z.infer<typeof KeyFileSchema>;

export function profileDir(home: string, profile: string): string {
  return join(home, profile);
}

const KEY_FILE_NAMES: Readonly<Record<KeyKind, string>> = { agent: "key.json", owner: "owner-key.json", turnkey: "turnkey-key.json" };
const INIT_COMMANDS: Readonly<Record<KeyKind, string>> = { agent: "init", owner: "owner init", turnkey: "identity init" };

export function keyFilePath(home: string, profile: string, kind: KeyKind): string {
  return join(profileDir(home, profile), KEY_FILE_NAMES[kind]);
}

const aadOf = (kind: KeyKind, address: string): Buffer => Buffer.from(`px402-key|v1|${kind}|${address}`);

function deriveKey(passphrase: string, salt: Buffer, n: number): Buffer {
  return scryptSync(passphrase.normalize("NFKC"), salt, 32, {
    N: n,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 256 * n * SCRYPT_R + 64 * 1024 * 1024,
  });
}

export interface WriteKeyInput {
  readonly home: string;
  readonly profile: string;
  readonly kind: KeyKind;
  /** 32 byte Ed25519 seed, or the P-256 scalar for a turnkey key. */
  readonly secretSeed: Uint8Array;
  readonly address: string;
  readonly passphrase: string;
  /** Tests lower this; production uses the default. */
  readonly scryptN?: number;
}

/** Refuses to overwrite an existing key: losing a key by re-running `init` would lose funds. */
export function writeKeyFile(input: WriteKeyInput): string {
  const path = keyFilePath(input.home, input.profile, input.kind);
  const n = input.scryptN ?? DEFAULT_SCRYPT_N;
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(input.passphrase, salt, n);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aadOf(input.kind, input.address));
  const ct = Buffer.concat([cipher.update(input.secretSeed), cipher.final(), cipher.getAuthTag()]);
  key.fill(0);
  const file: KeyFile = {
    v: 1,
    kind: input.kind,
    address: input.address,
    kdf: { name: "scrypt", n, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString("base64") },
    iv: iv.toString("base64"),
    ct: ct.toString("base64"),
  };
  mkdirSync(profileDir(input.home, input.profile), { recursive: true, mode: 0o700 });
  try {
    // `wx` fails if the file exists; mode applies at creation so the secret is never briefly world readable.
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  } catch (cause) {
    if ((cause as { code?: string }).code === "EEXIST")
      throw new AgentError("SDK_PROFILE_EXISTS", `a ${input.kind} key already exists at ${path}`, { cause });
    throw cause;
  }
  return path;
}

export interface OpenedKey {
  readonly address: string;
  /** 32 byte Ed25519 seed; the caller zeroizes it. */
  readonly secretSeed: Uint8Array;
}

export function readKeyFile(input: { home: string; profile: string; kind: KeyKind; passphrase: string }): OpenedKey {
  const path = keyFilePath(input.home, input.profile, input.kind);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (cause) {
    if ((cause as { code?: string }).code === "ENOENT")
      throw new AgentError("SDK_PROFILE_NOT_FOUND", `no ${input.kind} key at ${path}; run \`px402 ${INIT_COMMANDS[input.kind]}\``, {
        cause,
      });
    throw cause;
  }
  const file = KeyFileSchema.parse(JSON.parse(raw));
  if (file.kind !== input.kind) throw new AgentError("SDK_PROFILE_NOT_FOUND", `${path} is a ${file.kind} key`);
  const key = deriveKey(input.passphrase, Buffer.from(file.kdf.salt, "base64"), file.kdf.n);
  try {
    const sealed = Buffer.from(file.ct, "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(file.iv, "base64"));
    decipher.setAAD(aadOf(file.kind, file.address));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    const seed = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
    const secretSeed = new Uint8Array(seed);
    seed.fill(0);
    return { address: file.address, secretSeed };
  } catch (cause) {
    throw new AgentError("SDK_WRONG_PASSPHRASE", "wrong passphrase or corrupted key file", { cause });
  } finally {
    key.fill(0);
  }
}
