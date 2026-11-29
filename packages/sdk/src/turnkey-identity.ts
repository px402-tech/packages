// file: packages/sdk/src/turnkey-identity.ts
// The CLI's Turnkey identity: the sub-org root user's API key, imported once with `px402 identity init --import`.
//   <PX402_HOME>/<profile>/turnkey-key.json  the P-256 scalar, sealed like every other key file (store.ts)
//   <PX402_HOME>/<profile>/turnkey.json      {v:1, subOrgId, userId, publicKey}, public, so `identity show` needs no passphrase
// The CLI only imports an existing key: registering a new key on a sub-org root needs a credential the CLI does not have.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { importTurnkeyApiKey, type TurnkeyApiKey } from "@px402-tech/types";
import { AgentError } from "./errors";
import { keyFilePath, profileDir, readKeyFile, writeKeyFile } from "./store";

const lowerUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "expected a lowercase uuid");

export const TurnkeyIdentityFileSchema = z.strictObject({
  v: z.literal(1),
  subOrgId: lowerUuid,
  userId: lowerUuid,
  publicKey: z.string().regex(/^0[23][0-9a-f]{64}$/),
});
export type TurnkeyIdentityInfo = Omit<z.infer<typeof TurnkeyIdentityFileSchema>, "v">;

export interface TurnkeyIdentity {
  readonly subOrgId: string;
  readonly userId: string;
  readonly key: TurnkeyApiKey;
}

export interface IdentityLocation {
  readonly home: string;
  readonly profile: string;
}

export const turnkeyInfoPath = (home: string, profile: string): string => join(profileDir(home, profile), "turnkey.json");

/**
 * Checks the pair before anything is written, then seals the scalar and writes the public file. Refuses to overwrite:
 * writeKeyFile fails on an existing key, and the public file is written only after it succeeded.
 */
export async function importTurnkeyIdentity(
  input: IdentityLocation & {
    subOrgId: string;
    userId: string;
    publicKeyHex: string;
    privateKeyHex: string;
    passphrase: string;
    scryptN?: number;
  },
): Promise<TurnkeyIdentityInfo & { path: string }> {
  const ids = z.strictObject({ subOrgId: lowerUuid, userId: lowerUuid }).safeParse({ subOrgId: input.subOrgId, userId: input.userId });
  if (!ids.success) throw new AgentError("SDK_CONFIG_INVALID", "--sub-org and --user must be lowercase uuids");
  let key: TurnkeyApiKey;
  try {
    key = await importTurnkeyApiKey(input.publicKeyHex, input.privateKeyHex);
  } catch (cause) {
    throw new AgentError("SDK_CONFIG_INVALID", (cause as Error).message, { cause });
  }
  const scalar = Uint8Array.from(Buffer.from(input.privateKeyHex.trim().toLowerCase(), "hex"));
  try {
    const path = writeKeyFile({
      home: input.home,
      profile: input.profile,
      kind: "turnkey",
      secretSeed: scalar,
      address: key.publicKey,
      passphrase: input.passphrase,
      ...(input.scryptN === undefined ? {} : { scryptN: input.scryptN }),
    });
    const info: TurnkeyIdentityInfo = { subOrgId: ids.data.subOrgId, userId: ids.data.userId, publicKey: key.publicKey };
    writeFileSync(turnkeyInfoPath(input.home, input.profile), `${JSON.stringify({ v: 1, ...info }, null, 2)}\n`, { mode: 0o600 });
    return { ...info, path };
  } finally {
    scalar.fill(0);
  }
}

/** The public half only: no passphrase. */
export function readTurnkeyIdentityInfo(where: IdentityLocation): TurnkeyIdentityInfo {
  const path = turnkeyInfoPath(where.home, where.profile);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (cause) {
    if ((cause as { code?: string }).code === "ENOENT")
      throw new AgentError("SDK_PROFILE_NOT_FOUND", `no Turnkey identity at ${path}; run \`px402 identity init --import\``, { cause });
    throw cause;
  }
  const { v: _v, ...info } = TurnkeyIdentityFileSchema.parse(JSON.parse(raw));
  return info;
}

export async function openTurnkeyIdentity(where: IdentityLocation & { passphrase: string }): Promise<TurnkeyIdentity> {
  const info = readTurnkeyIdentityInfo(where);
  const opened = readKeyFile({ ...where, kind: "turnkey" });
  try {
    if (opened.address !== info.publicKey)
      throw new AgentError("SDK_CONFIG_INVALID", `${keyFilePath(where.home, where.profile, "turnkey")} belongs to another Turnkey key`);
    const key = await importTurnkeyApiKey(info.publicKey, Buffer.from(opened.secretSeed).toString("hex"));
    return { subOrgId: info.subOrgId, userId: info.userId, key };
  } finally {
    opened.secretSeed.fill(0);
  }
}
