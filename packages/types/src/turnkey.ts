// file: packages/types/src/turnkey.ts
// Turnkey API stamping and the Mint JWT activity body, on WebCrypto only so the CLI and a later web client share
// it without a Turnkey SDK package.
//   X-Stamp = base64url(JSON {publicKey, scheme: "SIGNATURE_SCHEME_TK_API_P256", signature}), where signature is the
//   DER hex of an ECDSA P-256 SHA-256 signature over the exact request body bytes.

export interface TurnkeyApiKey {
  /** Compressed P-256 public key, 66 lowercase hex characters. */
  readonly publicKey: string;
  readonly privateKey: CryptoKey;
}

const STAMP_SCHEME = "SIGNATURE_SCHEME_TK_API_P256";
const COMPRESSED_HEX = /^0[23][0-9a-f]{64}$/;
const SCALAR_HEX = /^[0-9a-f]{64}$/;
const enc = new TextEncoder();

// P-256 field prime and curve constant b, for decompressing the public key into the JWK x and y WebCrypto needs.
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

const hexToBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
const bytesToHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const b64urlToBytes = (s: string): Uint8Array => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const bytesToB64 = (bytes: Uint8Array): string => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
const bytesToB64url = (bytes: Uint8Array): string => bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const bigToBytes32 = (n: bigint): Uint8Array => hexToBytes(n.toString(16).padStart(64, "0"));

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
  }
  return result;
}

function decompress(publicHex: string): { x: Uint8Array; y: Uint8Array } {
  const x = BigInt(`0x${publicHex.slice(2)}`);
  if (x >= P) throw new Error("invalid Turnkey public key");
  const rhs = (((x * x * x - 3n * x + B) % P) + P) % P;
  // P = 3 mod 4, so the square root is rhs^((P+1)/4); a non-residue means the point is not on the curve.
  let y = modPow(rhs, (P + 1n) / 4n, P);
  if ((y * y) % P !== rhs) throw new Error("invalid Turnkey public key");
  if ((y & 1n) !== BigInt(parseInt(publicHex.slice(0, 2), 16) & 1)) y = P - y;
  return { x: bigToBytes32(x), y: bigToBytes32(y) };
}

const compress = (x: Uint8Array, y: Uint8Array): string => `${(y[31]! & 1) === 1 ? "03" : "02"}${bytesToHex(x)}`;

const ECDSA = { name: "ECDSA", hash: "SHA-256" } as const;
const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;

/** Imports a Turnkey API key pair from hex. Refuses a private key that does not belong to the public key. */
export async function importTurnkeyApiKey(publicHex: string, privateHex: string): Promise<TurnkeyApiKey> {
  const publicKey = publicHex.trim().toLowerCase();
  const scalar = privateHex.trim().toLowerCase();
  if (!COMPRESSED_HEX.test(publicKey)) throw new Error("the Turnkey public key must be 66 hex characters starting with 02 or 03");
  if (!SCALAR_HEX.test(scalar)) throw new Error("the Turnkey private key must be 64 hex characters");
  const { x, y } = decompress(publicKey);
  const d = hexToBytes(scalar);
  const pub = { kty: "EC", crv: "P-256", x: bytesToB64url(x), y: bytesToB64url(y) };
  const mismatch = new Error("the Turnkey private key does not match the public key");
  const privateKey = await crypto.subtle.importKey("jwk", { ...pub, d: bytesToB64url(d) }, P256, false, ["sign"]).catch(() => {
    throw mismatch;
  });
  d.fill(0);
  const verifyKey = await crypto.subtle.importKey("jwk", pub, P256, false, ["verify"]);
  // Bun refuses a mismatched JWK at import, but WebCrypto does not require it; without this probe a wrong pair would
  // only show up later as a Turnkey 401.
  const probe = enc.encode("px402-turnkey-key-check");
  if (!(await crypto.subtle.verify(ECDSA, verifyKey, await crypto.subtle.sign(ECDSA, privateKey, probe), probe))) throw mismatch;
  return { publicKey, privateKey };
}

export async function generateTurnkeyApiKey(): Promise<{ key: TurnkeyApiKey; privateHex: string }> {
  const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const privateHex = bytesToHex(b64urlToBytes(jwk.d ?? ""));
  const publicHex = compress(b64urlToBytes(jwk.x ?? ""), b64urlToBytes(jwk.y ?? ""));
  return { key: await importTurnkeyApiKey(publicHex, privateHex), privateHex };
}

/** WebCrypto returns r||s (P1363); Turnkey wants ASN.1 DER. */
function p1363ToDer(sig: Uint8Array): Uint8Array {
  const int = (half: Uint8Array): number[] => {
    let i = 0;
    while (i < half.length - 1 && half[i] === 0) i++;
    const v = Array.from(half.subarray(i));
    return v[0]! >= 0x80 ? [0, ...v] : v;
  };
  const r = int(sig.subarray(0, 32));
  const s = int(sig.subarray(32, 64));
  return Uint8Array.from([0x30, r.length + s.length + 4, 0x02, r.length, ...r, 0x02, s.length, ...s]);
}

/** The X-Stamp header value: base64url of JSON {publicKey, scheme, signature} with a DER hex signature over `body`. */
export async function stampTurnkeyRequest(body: string, key: TurnkeyApiKey): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign(ECDSA, key.privateKey, enc.encode(body)));
  const stamp = JSON.stringify({ publicKey: key.publicKey, scheme: STAMP_SCHEME, signature: bytesToHex(p1363ToDer(sig)) });
  return bytesToB64url(enc.encode(stamp));
}

/** "sha-256=:" + standard base64 of the digest + ":" */
export async function contentDigest(bytes: Uint8Array): Promise<string> {
  return `sha-256=:${bytesToB64(new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes))))}:`;
}

const TERMINAL_OK = "ACTIVITY_STATUS_COMPLETED";
const TERMINAL_FAILED = new Set([
  "ACTIVITY_STATUS_FAILED",
  "ACTIVITY_STATUS_REJECTED",
  "ACTIVITY_STATUS_CONSENSUS_NEEDED",
  "ACTIVITY_STATUS_AUTHENTICATORS_NEEDED",
]);

interface ActivityShape {
  readonly id?: unknown;
  readonly status?: unknown;
  readonly organizationId?: unknown;
  readonly result?: unknown;
}

function activityOf(v: unknown): ActivityShape | undefined {
  const a = v !== null && typeof v === "object" ? (v as { activity?: unknown }).activity : undefined;
  return a !== null && typeof a === "object" ? (a as ActivityShape) : undefined;
}

/** Produces the X-Stamp header value for these exact body bytes; a CLI key and a KMS-held key both fit. */
export type TurnkeyStamper = (bodyText: string) => Promise<string>;

/** A non-2xx Turnkey answer. `code` is Turnkey's numeric error code (7 denied by policy, 16 unauthenticated). */
export interface TurnkeyApiError {
  readonly httpStatus: number;
  readonly code?: number;
  readonly message: string;
}

export function parseTurnkeyError(status: number, json: unknown): TurnkeyApiError {
  const e = json !== null && typeof json === "object" ? (json as { code?: unknown; message?: unknown }) : {};
  const code = typeof e.code === "number" && Number.isInteger(e.code) ? e.code : undefined;
  // Capped: Turnkey messages can quote the request, and callers may log this.
  const message = typeof e.message === "string" ? e.message.slice(0, 200) : "";
  return code === undefined ? { httpStatus: status, message } : { httpStatus: status, code, message };
}

/**
 * One POST of already-stamped bytes. It never throws on a non-2xx answer, so a caller can tell a 429 from a policy
 * denial and resend the same bytes with the same stamp. A body that is not JSON comes back as `json: undefined`.
 */
export async function turnkeyPost(opts: {
  readonly baseUrl: string;
  readonly path: string;
  readonly bodyText: string;
  readonly stamp: string;
  readonly fetch: typeof fetch;
  readonly signal: AbortSignal;
}): Promise<{ status: number; json: unknown }> {
  const res = await opts.fetch(`${opts.baseUrl.replace(/\/+$/, "")}${opts.path}`, {
    method: "POST",
    // The stamp signs these exact bytes, so the body is sent as the same string, never re-serialized.
    headers: { "content-type": "application/json", "x-stamp": opts.stamp },
    body: opts.bodyText,
    redirect: "error",
    signal: opts.signal,
  });
  const json: unknown = await res.json().catch(() => undefined);
  return { status: res.status, json };
}

interface PostOpts {
  readonly baseUrl: string;
  readonly path: string;
  readonly body: unknown;
  readonly key: TurnkeyApiKey;
  readonly fetch: typeof fetch;
  readonly deadline: number;
}

async function post(opts: PostOpts): Promise<unknown> {
  const bodyText = JSON.stringify(opts.body);
  const res = await turnkeyPost({
    baseUrl: opts.baseUrl,
    path: opts.path,
    bodyText,
    stamp: await stampTurnkeyRequest(bodyText, opts.key),
    fetch: opts.fetch,
    signal: AbortSignal.timeout(Math.max(1, opts.deadline - Date.now())),
  });
  if (res.status < 200 || res.status > 299) {
    const e = parseTurnkeyError(res.status, res.json);
    const detail = [e.code, e.message === "" ? undefined : e.message].filter((x) => x !== undefined).join(" ");
    throw new Error(`Turnkey ${opts.path} answered ${res.status}${detail === "" ? "" : `: ${detail}`}`);
  }
  return res.json;
}

/**
 * POSTs the exact signed JSON bytes. A query answers directly; an activity is polled through get_activity until it
 * reaches a terminal status, and any terminal status other than COMPLETED throws.
 */
export async function turnkeyCall(opts: {
  baseUrl: string;
  path: string;
  body: unknown;
  key: TurnkeyApiKey;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<unknown> {
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  const io = { baseUrl: opts.baseUrl, key: opts.key, fetch: opts.fetch ?? fetch, deadline };
  let res = await post({ ...io, path: opts.path, body: opts.body });
  for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
    const activity = activityOf(res);
    if (activity === undefined || activity.status === TERMINAL_OK) return res;
    if (typeof activity.status === "string" && TERMINAL_FAILED.has(activity.status))
      throw new Error(`Turnkey activity ${String(activity.id)} ended ${activity.status}`);
    if (Date.now() + delay >= deadline)
      throw new Error(`Turnkey activity ${String(activity.id)} still ${String(activity.status)} at the timeout`);
    await new Promise((r) => setTimeout(r, delay));
    res = await post({
      ...io,
      path: "/public/v1/query/get_activity",
      body: { organizationId: activity.organizationId, activityId: activity.id },
    });
  }
}

/** Reads a field of an activity result whatever its version suffix (mintJwtResult, signRawPayloadResult, ...). */
export function activityResultField(res: unknown, prefix: string, field: string): unknown {
  const result = activityOf(res)?.result;
  if (result === null || typeof result !== "object") return undefined;
  const hit = Object.entries(result as Record<string, unknown>).find(
    ([k, v]) => k.startsWith(prefix) && v !== null && typeof v === "object",
  );
  return hit === undefined ? undefined : (hit[1] as Record<string, unknown>)[field];
}

/** The ACTIVITY_TYPE_MINT_JWT body for one HTTP request (JWT_PROFILE_HTTP_AUTHZ_V1). */
export async function mintJwtActivity(input: {
  subOrgId: string;
  userId: string;
  audience: string;
  method: string;
  path: string;
  query: string;
  headers: readonly (readonly [string, string])[];
  body: Uint8Array;
  ttlSeconds: number;
  issuedAtSec: number;
  timestampMs: number;
}): Promise<object> {
  const ttl = Math.min(300, Math.max(1, Math.floor(input.ttlSeconds)));
  return {
    type: "ACTIVITY_TYPE_MINT_JWT",
    timestampMs: String(input.timestampMs),
    organizationId: input.subOrgId,
    parameters: {
      profile: "JWT_PROFILE_HTTP_AUTHZ_V1",
      audience: input.audience,
      httpAuthzV1: {
        method: input.method,
        path: input.path,
        query: input.query,
        headerNames: input.headers.map(([name]) => name.toLowerCase()),
        headerDigest: await Promise.all(input.headers.map(([, value]) => contentDigest(enc.encode(value)))),
        bodyDigest: await contentDigest(input.body),
        subject: input.userId,
        timeToLiveSeconds: String(ttl),
        issuedAt: String(input.issuedAtSec),
      },
    },
  };
}
