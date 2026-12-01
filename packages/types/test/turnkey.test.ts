// file: packages/types/test/turnkey.test.ts
import { createHash, verify } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  activityResultField,
  contentDigest,
  generateTurnkeyApiKey,
  importTurnkeyApiKey,
  mintJwtActivity,
  parseTurnkeyError,
  stampTurnkeyRequest,
  turnkeyCall,
  turnkeyPost,
  type TurnkeyApiKey,
} from "../src/turnkey";

type Jwk = { readonly x?: string | undefined; readonly y?: string | undefined; readonly d?: string | undefined };
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const b64url = (s: string): Buffer => Buffer.from(s, "base64url");

/** A key pair made outside the module under test, so import and compression are checked against WebCrypto itself. */
async function referencePair(): Promise<{ publicHex: string; privateHex: string; jwk: Jwk }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const y = b64url(jwk.y ?? "");
  return { publicHex: `${(y[31]! & 1) === 1 ? "03" : "02"}${hex(b64url(jwk.x ?? ""))}`, privateHex: hex(b64url(jwk.d ?? "")), jwk };
}

function decodeStamp(stamp: string): { publicKey: string; scheme: string; signature: string } {
  return JSON.parse(b64url(stamp).toString("utf8")) as { publicKey: string; scheme: string; signature: string };
}

const verifyStamp = (stamp: string, body: string, jwk: Jwk): boolean =>
  verify(
    "sha256",
    Buffer.from(body),
    { key: { kty: "EC", crv: "P-256", x: jwk.x ?? "", y: jwk.y ?? "" }, format: "jwk", dsaEncoding: "der" },
    Buffer.from(decodeStamp(stamp).signature, "hex"),
  );

describe("Turnkey API keys", () => {
  test("imports a pair of either y parity and refuses a private key from another pair", async () => {
    const parities = new Set<string>();
    for (let i = 0; i < 12 && parities.size < 2; i++) {
      const ref = await referencePair();
      const key = await importTurnkeyApiKey(ref.publicHex.toUpperCase(), ref.privateHex);
      expect(key.publicKey).toBe(ref.publicHex);
      expect(key.privateKey.extractable).toBe(false);
      parities.add(ref.publicHex.slice(0, 2));
    }
    expect(parities.size).toBe(2);
    const a = await referencePair();
    const b = await referencePair();
    await expect(importTurnkeyApiKey(a.publicHex, b.privateHex)).rejects.toThrow("does not match");
  });

  test("refuses malformed hex and a point that is not on the curve", async () => {
    const ref = await referencePair();
    await expect(importTurnkeyApiKey(`04${ref.publicHex.slice(2)}`, ref.privateHex)).rejects.toThrow("66 hex");
    await expect(importTurnkeyApiKey(ref.publicHex, ref.privateHex.slice(2))).rejects.toThrow("64 hex");
    // About half of all x values have no y on P-256; the first small one is found here rather than hard-coded.
    let rejected = false;
    for (let x = 1; x < 64 && !rejected; x++) {
      const candidate = `02${x.toString(16).padStart(64, "0")}`;
      rejected = await importTurnkeyApiKey(candidate, ref.privateHex).then(
        () => false,
        (e: Error) => e.message === "invalid Turnkey public key",
      );
    }
    expect(rejected).toBe(true);
  });

  test("generate gives a usable pair whose hex re-imports", async () => {
    const { key, privateHex } = await generateTurnkeyApiKey();
    expect(key.publicKey).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(privateHex).toMatch(/^[0-9a-f]{64}$/);
    expect((await importTurnkeyApiKey(key.publicKey, privateHex)).publicKey).toBe(key.publicKey);
  });
});

describe("stampTurnkeyRequest", () => {
  test("is base64url JSON with the P256 scheme and a DER signature over the exact body", async () => {
    const ref = await referencePair();
    const key = await importTurnkeyApiKey(ref.publicHex, ref.privateHex);
    const body = JSON.stringify({ organizationId: "x", n: 1 });
    for (let i = 0; i < 8; i++) {
      const stamp = await stampTurnkeyRequest(body, key);
      expect(stamp).toMatch(/^[A-Za-z0-9_-]+$/);
      const s = decodeStamp(stamp);
      expect(Object.keys(s)).toEqual(["publicKey", "scheme", "signature"]);
      expect(s.publicKey).toBe(ref.publicHex);
      expect(s.scheme).toBe("SIGNATURE_SCHEME_TK_API_P256");
      expect(s.signature.slice(0, 2)).toBe("30");
      expect(verifyStamp(stamp, body, ref.jwk)).toBe(true);
      expect(verifyStamp(stamp, `${body} `, ref.jwk)).toBe(false);
    }
  });
});

describe("contentDigest and mintJwtActivity", () => {
  test("digest is RFC 9530 style with standard base64", async () => {
    expect(await contentDigest(new Uint8Array())).toBe("sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:");
    const body = new TextEncoder().encode('{"a":1}');
    expect(await contentDigest(body)).toBe(`sha-256=:${createHash("sha256").update(body).digest("base64")}:`);
  });

  test("builds the Mint JWT activity, binds every header in order, clamps the lifetime", async () => {
    const body = new TextEncoder().encode('{"slug":"acme"}');
    const a = (await mintJwtActivity({
      subOrgId: "11111111-1111-4111-8111-111111111111",
      userId: "22222222-2222-4222-8222-222222222222",
      audience: "https://devnet.platform.px402.tech",
      method: "POST",
      path: "/orgs",
      query: "",
      headers: [
        ["Content-Type", "application/json"],
        ["x-px402-nonce", "n".repeat(22)],
      ],
      body,
      ttlSeconds: 900,
      issuedAtSec: 1_700_000_000,
      timestampMs: 1_700_000_000_123,
    })) as Record<string, unknown>;
    expect(a).toEqual({
      type: "ACTIVITY_TYPE_MINT_JWT",
      timestampMs: "1700000000123",
      organizationId: "11111111-1111-4111-8111-111111111111",
      parameters: {
        profile: "JWT_PROFILE_HTTP_AUTHZ_V1",
        audience: "https://devnet.platform.px402.tech",
        httpAuthzV1: {
          method: "POST",
          path: "/orgs",
          query: "",
          headerNames: ["content-type", "x-px402-nonce"],
          headerDigest: [
            await contentDigest(new TextEncoder().encode("application/json")),
            await contentDigest(new TextEncoder().encode("n".repeat(22))),
          ],
          bodyDigest: await contentDigest(body),
          subject: "22222222-2222-4222-8222-222222222222",
          timeToLiveSeconds: "300",
          issuedAt: "1700000000",
        },
      },
    });
    const low = (await mintJwtActivity({ ...baseMint, ttlSeconds: 0 })) as { parameters: { httpAuthzV1: { timeToLiveSeconds: string } } };
    expect(low.parameters.httpAuthzV1.timeToLiveSeconds).toBe("1");
  });
});

const baseMint = {
  subOrgId: "s",
  userId: "u",
  audience: "https://a.example",
  method: "GET",
  path: "/me",
  query: "",
  headers: [],
  body: new Uint8Array(),
  ttlSeconds: 60,
  issuedAtSec: 1,
  timestampMs: 1,
} as const;

describe("turnkeyCall", () => {
  async function setup(): Promise<{ key: TurnkeyApiKey; jwk: Jwk }> {
    const ref = await referencePair();
    return { key: await importTurnkeyApiKey(ref.publicHex, ref.privateHex), jwk: ref.jwk };
  }

  test("sends the signed bytes and polls get_activity until COMPLETED", async () => {
    const { key, jwk } = await setup();
    const seen: { url: string; body: string; stampOk: boolean }[] = [];
    let polls = 0;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body);
      const stamp = new Headers(init?.headers).get("x-stamp") ?? "";
      seen.push({ url: String(input), body, stampOk: verifyStamp(stamp, body, jwk) });
      if (String(input).endsWith("/submit/mint_jwt"))
        return Response.json({ activity: { id: "act-1", organizationId: "org-1", status: "ACTIVITY_STATUS_PENDING" } });
      polls++;
      const status = polls < 2 ? "ACTIVITY_STATUS_PENDING" : "ACTIVITY_STATUS_COMPLETED";
      return Response.json({ activity: { id: "act-1", organizationId: "org-1", status, result: { mintJwtResult: { jwt: "a.b.c" } } } });
    }) as typeof fetch;
    const res = await turnkeyCall({
      baseUrl: "https://tk.example/",
      path: "/public/v1/submit/mint_jwt",
      body: { hello: "w" },
      key,
      fetch: fakeFetch,
    });
    expect(activityResultField(res, "mintJwtResult", "jwt")).toBe("a.b.c");
    expect(seen.map((s) => s.url)).toEqual([
      "https://tk.example/public/v1/submit/mint_jwt",
      "https://tk.example/public/v1/query/get_activity",
      "https://tk.example/public/v1/query/get_activity",
    ]);
    expect(seen.every((s) => s.stampOk)).toBe(true);
    expect(seen[0]!.body).toBe('{"hello":"w"}');
    expect(JSON.parse(seen[1]!.body)).toEqual({ organizationId: "org-1", activityId: "act-1" });
  });

  test("a query answers directly; a failed activity and an HTTP error throw without echoing the request", async () => {
    const { key } = await setup();
    const query = (async () => Response.json({ wallets: [] })) as unknown as typeof fetch;
    expect(
      await turnkeyCall({ baseUrl: "https://tk.example", path: "/public/v1/query/list_wallets", body: {}, key, fetch: query }),
    ).toEqual({ wallets: [] });
    const failed = (async () => Response.json({ activity: { id: "a", status: "ACTIVITY_STATUS_FAILED" } })) as unknown as typeof fetch;
    await expect(turnkeyCall({ baseUrl: "https://tk.example", path: "/p", body: {}, key, fetch: failed })).rejects.toThrow(
      "ended ACTIVITY_STATUS_FAILED",
    );
    const denied = (async () => Response.json({ code: 16, message: "unauthenticated" }, { status: 401 })) as unknown as typeof fetch;
    await expect(
      turnkeyCall({ baseUrl: "https://tk.example", path: "/p", body: { secret: "s3cr3t" }, key, fetch: denied }),
    ).rejects.toThrow("Turnkey /p answered 401: 16 unauthenticated");
  });

  test("gives up on an activity still pending at the timeout", async () => {
    const { key } = await setup();
    const pending = (async () =>
      Response.json({ activity: { id: "a", organizationId: "o", status: "ACTIVITY_STATUS_PENDING" } })) as unknown as typeof fetch;
    await expect(turnkeyCall({ baseUrl: "https://tk.example", path: "/p", body: {}, key, fetch: pending, timeoutMs: 300 })).rejects.toThrow(
      "at the timeout",
    );
  });

  test("activityResultField reads any version suffix and tolerates missing results", () => {
    const res = { activity: { result: { signRawPayloadResultV2: null, signRawPayloadResult: { r: "aa", s: "bb" } } } };
    expect(activityResultField(res, "signRawPayloadResult", "r")).toBe("aa");
    expect(activityResultField({}, "signRawPayloadResult", "r")).toBeUndefined();
  });
});

describe("turnkeyPost and parseTurnkeyError", () => {
  test("sends the given bytes and stamp unchanged and returns non-2xx answers instead of throwing", async () => {
    const seen: { url: string; body: string; stamp: string | null; redirect: string | undefined }[] = [];
    const answers = [
      Response.json({ code: 7, message: "policy denied" }, { status: 403 }),
      new Response("rate limited", { status: 429 }),
      Response.json({ ok: true }),
    ];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        body: String(init?.body),
        stamp: new Headers(init?.headers).get("x-stamp"),
        redirect: init?.redirect,
      });
      return answers.shift()!;
    }) as typeof fetch;
    const io = { baseUrl: "https://tk.example//", path: "/public/v1/submit/sign_transaction", fetch: fakeFetch };
    const bodyText = '{"b":1, "a":2}';
    const signal = AbortSignal.timeout(5_000);
    expect(await turnkeyPost({ ...io, bodyText, stamp: "STAMP", signal })).toEqual({
      status: 403,
      json: { code: 7, message: "policy denied" },
    });
    expect(await turnkeyPost({ ...io, bodyText, stamp: "STAMP", signal })).toEqual({ status: 429, json: undefined });
    expect(await turnkeyPost({ ...io, bodyText, stamp: "STAMP", signal })).toEqual({ status: 200, json: { ok: true } });
    // A retry after a 429 must be the same request: same bytes (not re-serialized) and the same stamp.
    for (const s of seen)
      expect(s).toEqual({ url: "https://tk.example/public/v1/submit/sign_transaction", body: bodyText, stamp: "STAMP", redirect: "error" });
  });

  test("parseTurnkeyError keeps a numeric code, caps the message, and tolerates any body", () => {
    expect(parseTurnkeyError(403, { code: 7, message: "denied" })).toEqual({ httpStatus: 403, code: 7, message: "denied" });
    expect(parseTurnkeyError(401, { code: 16, message: "x".repeat(500) }).message).toHaveLength(200);
    expect(parseTurnkeyError(429, undefined)).toEqual({ httpStatus: 429, message: "" });
    expect(parseTurnkeyError(500, { code: "7", message: 3 })).toEqual({ httpStatus: 500, message: "" });
    expect(parseTurnkeyError(400, "text")).toEqual({ httpStatus: 400, message: "" });
  });
});

describe("the ./turnkey subpath export", () => {
  test("turnkey.ts imports nothing, so the sign-in page bundle that imports it carries no zod", async () => {
    const text = await Bun.file(new URL("../src/turnkey.ts", import.meta.url)).text();
    expect(new Bun.Transpiler({ loader: "ts" }).scanImports(text)).toEqual([]);
    expect(/^\s*(import|export)\s[^;]*\sfrom\s/m.test(text)).toBe(false);
  });
  test("the package resolves @px402-tech/types/turnkey with the same exports", async () => {
    // This tree exports the source; the published package exports what it builds from it.
    const pkg = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as {
      exports: Record<string, string | { default: string }>;
    };
    const target = pkg.exports["./turnkey"]!;
    expect(["./src/turnkey.ts", "./dist/turnkey.js"]).toContain(typeof target === "string" ? target : target.default);
    const sub = await import("@px402-tech/types/turnkey");
    // Built output is a separate module from the source, so the exports are compared, not the function objects.
    expect(Object.keys(sub).sort()).toEqual(Object.keys(await import("../src/turnkey")).sort());
    expect(typeof sub.stampTurnkeyRequest).toBe(typeof stampTurnkeyRequest);
  });
});
