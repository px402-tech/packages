// file: packages/sdk/src/profile.ts
// Creating and reading a profile's key without any network: `init`, `address`, `owner init` all use this.
import { randomBytes } from "node:crypto";
import { deriveAddresses, type Addresses } from "./derive";
import { DEFAULT_SCRYPT_N, readKeyFile, writeKeyFile, type KeyKind } from "./store";

export interface ProfileLocation {
  readonly home: string;
  readonly profile: string;
  readonly kind: KeyKind;
}

export interface CreatedProfile extends Addresses {
  readonly path: string;
}

/** Generates a fresh Ed25519 key locally, seals it with the passphrase, and reports the public addresses. */
export async function createProfileKey(input: ProfileLocation & { passphrase: string; scryptN?: number }): Promise<CreatedProfile> {
  const secretSeed = new Uint8Array(randomBytes(32));
  try {
    const addresses = await deriveAddresses(secretSeed);
    const path = writeKeyFile({
      home: input.home,
      profile: input.profile,
      kind: input.kind,
      secretSeed,
      address: addresses.address,
      passphrase: input.passphrase,
      scryptN: input.scryptN ?? DEFAULT_SCRYPT_N,
    });
    return { ...addresses, path };
  } finally {
    secretSeed.fill(0);
  }
}

export async function profileAddresses(input: ProfileLocation & { passphrase: string }): Promise<Addresses> {
  const opened = readKeyFile(input);
  try {
    return await deriveAddresses(opened.secretSeed);
  } finally {
    opened.secretSeed.fill(0);
  }
}
