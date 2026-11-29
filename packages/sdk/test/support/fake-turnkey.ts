// file: packages/sdk/test/support/fake-turnkey.ts
// A stand-in for the Turnkey API: it checks each X-Stamp against the registered API key, turns Mint JWT parameters into
// the claims Turnkey issues (iss, aud, iat, exp, org, sub, tk_request, tk_body_digest, tk_header_digest),
// signs them with a test ES256 key, and serves a Solana wallet whose raw-sign is a real Ed25519 signature. Used by the
// SDK tests and by the px402 server's contract test that runs the CLI client against the real middleware.
import { ECDH, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { encodeBase58 } from "@px402-tech/types";

export const JWT_TYP = "application/vnd.turnkey.http-authz-v1+jwt";
const enc = new TextEncoder();
const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

export interface MintRecord {
  readonly organizationId: string;
  readonly audience: string;
  readonly params: {
    readonly method: string;
    readonly path: string;
    readonly query?: string;
    readonly headerNames?: readonly string[];
    readonly headerDigest?: readonly string[];
    readonly bodyDigest: string;
    readonly subject: string;
    readonly timeToLiveSeconds: string;
    readonly issuedAt: string;
  };
  readonly jwt: string;
}

export interface FakeTurnkey {
  readonly fetch: typeof fetch;
  readonly mints: MintRecord[];
  readonly paths: string[];
  readonly kid: string;
  /** The public JWK set, as TURNKEY_JWT_KEYS would pin it. */
  readonly jwks: { readonly keys: readonly Record<string, string>[] };
  readonly walletAddress: string;
}

export interface FakeTurnkeyOptions {
  readonly parentOrgId: string;
  readonly subOrgId: string;
  /** Compressed P-256 public key of the CLI's API key; any other stamp gets a 401. */
  readonly apiPublicKey: string;
  /** Overrides the issued claims, for negative cases. */
  readonly claims?: (c: Record<string, unknown>) => Record<string, unknown>;
}

function stampValid(stamp: string | null, body: string, apiPublicKey: string): boolean {
  if (stamp === null) return false;
  const s = JSON.parse(Buffer.from(stamp, "base64url").toString("utf8")) as { publicKey?: string; scheme?: string; signature?: string };
  if (s.publicKey !== apiPublicKey || s.scheme !== "SIGNATURE_SCHEME_TK_API_P256" || typeof s.signature !== "string") return false;
  const raw = Buffer.from(ECDH.convertKey(apiPublicKey, "prime256v1", "hex", "hex", "uncompressed") as string, "hex");
  const key = createPublicKey({
    key: { kty: "EC", crv: "P-256", x: b64url(raw.subarray(1, 33)), y: b64url(raw.subarray(33)) },
    format: "jwk",
  });
  return verify("sha256", Buffer.from(body), { key, dsaEncoding: "der" }, Buffer.from(s.signature, "hex"));
}

export async function createFakeTurnkey(opts: FakeTurnkeyOptions): Promise<FakeTurnkey> {
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pub = await crypto.subtle.exportKey("jwk", signing.publicKey);
  const kid = `test-${crypto.randomUUID()}`;
  const wallet = generateKeyPairSync("ed25519");
  const walletAddress = encodeBase58(new Uint8Array(Buffer.from(wallet.publicKey.export({ format: "jwk" }).x ?? "", "base64url")));
  const mints: MintRecord[] = [];
  const paths: string[] = [];
  let seq = 0;

  const completed = (result: Record<string, unknown>) =>
    Response.json({ activity: { id: `act-${++seq}`, organizationId: opts.subOrgId, status: "ACTIVITY_STATUS_COMPLETED", result } });

  async function mintJwt(body: {
    organizationId: string;
    parameters: { audience: string; httpAuthzV1: MintRecord["params"] };
  }): Promise<string> {
    const p = body.parameters.httpAuthzV1;
    const iat = Number(p.issuedAt);
    const base: Record<string, unknown> = {
      iss: `https://id.turnkey.com/t/${opts.parentOrgId}`,
      aud: body.parameters.audience,
      iat,
      exp: iat + Number(p.timeToLiveSeconds),
      org: `urn:turnkey:org:${body.organizationId}`,
      sub: `urn:turnkey:user:${p.subject}`,
      tk_request: { method: p.method, path: p.path, query: p.query ?? "", headers: p.headerNames ?? [] },
      tk_body_digest: p.bodyDigest,
      tk_header_digest: p.headerDigest ?? [],
    };
    const claims = opts.claims === undefined ? base : opts.claims(base);
    const h = b64url(enc.encode(JSON.stringify({ alg: "ES256", typ: JWT_TYP, kid })));
    const c = b64url(enc.encode(JSON.stringify(claims)));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing.privateKey, enc.encode(`${h}.${c}`)));
    const jwt = `${h}.${c}.${b64url(sig)}`;
    mints.push({ organizationId: body.organizationId, audience: body.parameters.audience, params: p, jwt });
    return jwt;
  }

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const text = String(init?.body ?? "");
    paths.push(url.pathname);
    if (!stampValid(new Headers(init?.headers).get("x-stamp"), text, opts.apiPublicKey))
      return Response.json({ code: 16, message: "could not verify stamp" }, { status: 401 });
    const body = JSON.parse(text) as { organizationId?: string; walletId?: string; parameters?: Record<string, unknown> };
    if (body.organizationId !== opts.subOrgId) return Response.json({ code: 7, message: "wrong organization" }, { status: 403 });
    switch (url.pathname) {
      case "/public/v1/submit/mint_jwt":
        return completed({ mintJwtResult: { jwt: await mintJwt(body as never), signingKeyJwk: JSON.stringify(pub) } });
      case "/public/v1/query/list_wallets":
        return Response.json({ wallets: [{ walletId: "wallet-empty" }, { walletId: "wallet-1" }] });
      case "/public/v1/query/list_wallet_accounts":
        return Response.json({
          accounts:
            body.walletId === "wallet-1"
              ? [
                  { address: "0xabc", path: "m/44'/60'/0'/0/0", addressFormat: "ADDRESS_FORMAT_ETHEREUM" },
                  { address: walletAddress, path: "m/44'/501'/0'/0'", addressFormat: "ADDRESS_FORMAT_SOLANA" },
                ]
              : [],
        });
      case "/public/v1/submit/sign_raw_payload": {
        const params = body.parameters as { signWith: string; payload: string; encoding: string; hashFunction: string };
        if (
          params.signWith !== walletAddress ||
          params.encoding !== "PAYLOAD_ENCODING_HEXADECIMAL" ||
          params.hashFunction !== "HASH_FUNCTION_NOT_APPLICABLE"
        )
          return Response.json({ code: 3, message: "bad sign request" }, { status: 400 });
        const sig = sign(null, Buffer.from(params.payload, "hex"), wallet.privateKey);
        return completed({
          signRawPayloadResult: { r: sig.subarray(0, 32).toString("hex"), s: sig.subarray(32).toString("hex"), v: "00" },
        });
      }
      default:
        return Response.json({ code: 5, message: "not found" }, { status: 404 });
    }
  }) as typeof fetch;

  return {
    fetch: fakeFetch,
    mints,
    paths,
    kid,
    jwks: { keys: [{ kty: "EC", crv: "P-256", kid, x: pub.x ?? "", y: pub.y ?? "", alg: "ES256", use: "sig" }] },
    walletAddress,
  };
}
