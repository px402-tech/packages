import { fingerprintOfBytes } from "@px402-tech/types";

export const prepareFingerprintFor = (importPublicKeyB64url: string) =>
  fingerprintOfBytes(new Uint8Array(Buffer.from(importPublicKeyB64url, "base64url")));
