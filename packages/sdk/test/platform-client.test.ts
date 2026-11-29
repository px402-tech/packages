// file: packages/sdk/test/platform-client.test.ts
// The client binds into the Mint JWT exactly what it then sends. A fake platform reads each token's claims and compares
// them with the request it received; the px402 server's contract test does the same against its real middleware.
import { createDecipheriv, createPrivateKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { contentDigest, fingerprintOfBytes, generateTurnkeyApiKey, type TurnkeyApiKey } from "@px402-tech/types";
import { runCli, type CliIo } from "../src/cli";
import { SEED_IMPORT_INFO } from "../src/owner";
import { MINT_TTL_SECONDS, PlatformApiError, createPlatformClient } from "../src/platform-client";
import { importTurnkeyIdentity } from "../src/turnkey-identity";
import { createFakeTurnkey, type FakeTurnkey } from "./support/fake-turnkey";

const PARENT = "99999999-9999-4999-8999-999999999999";
const SUB_ORG = "aaaaaaaa-1111-4111-8111-111111111111";
const USER = "bbbbbbbb-2222-4222-8222-222222222222";
const BASE = "https://platform.example.com";
const TRACE = "01JPX4020000000000000000TR";
const SHIELDED =
  "r8AvGJ821tgHJUfz33oEZU5Dw9bvQMzLYrGSXqMKRi8cuY6zph6JQPT5M5z2WENb2HcNE6GZVzKsbrMxi5d5R73cZQQTutwVeWJY9Ef2p6vLv5iE8bHP6GLr12pZmT8DMUeo24";

interface Seen {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: Uint8Array;
  readonly claims: Record<string, unknown>;
}

const claimsOf = (jwt: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;

/** What the server's binding checks do, minus the signature: every bound field must equal the request as received. */
async function bindingProblem(s: Seen): Promise<string | null> {
  const r = s.claims["tk_request"] as { method: string; path: string; query: string; headers: string[] };
  if (r.method !== s.method) return "method";
  if (r.path !== s.url.pathname) return "path";
  if (r.query !== s.url.search.slice(1)) return "query";
  if (s.claims["tk_body_digest"] !== (await contentDigest(s.body))) return "body";
  if (s.body.length > 0 && !r.headers.includes("content-type")) return "unbound_content_type";
  const digests = s.claims["tk_header_digest"] as string[];
  for (const [i, name] of r.headers.entries()) {
    const v = s.headers.get(name);
    if (v === null || digests[i] !== (await contentDigest(new TextEncoder().encode(v)))) return `header ${name}`;
  }
  return r.headers.includes("x-px402-nonce") ? null : "nonce_unbound";
}

let key: TurnkeyApiKey;
let privateHex: string;
let tk: FakeTurnkey;

beforeAll(async () => {
  ({ key, privateHex } = await generateTurnkeyApiKey());
  tk = await createFakeTurnkey({ parentOrgId: PARENT, subOrgId: SUB_ORG, apiPublicKey: key.publicKey });
});

/** A fake platform: records each request with its token's claims, answers from `answer`. */
function platform(answer: (s: Seen) => Response | Promise<Response>): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin === "https://api.turnkey.test") return tk.fetch(input, init);
    const headers = new Headers(init?.headers);
    const token = /^Bearer (\S+)$/.exec(headers.get("authorization") ?? "")?.[1] ?? "";
    const body = init?.body === undefined ? new Uint8Array() : new Uint8Array(init.body as Uint8Array);
    const s: Seen = { method: init?.method ?? "GET", url, headers, body, claims: claimsOf(token) };
    seen.push(s);
    return answer(s);
  }) as typeof fetch;
  return { fetch: f, seen };
}

const client = (f: typeof fetch) =>
  createPlatformClient({
    baseUrl: `${BASE}/`,
    turnkeyUrl: "https://api.turnkey.test",
    identity: { subOrgId: SUB_ORG, userId: USER, key },
    fetch: f,
  });

const Any = z.unknown();

describe("platform client binding", () => {
  test("a GET with a query signs the raw query it sends, and binds only the nonce header", async () => {
    const p = platform(() => Response.json({ ok: true }));
    const query = new URLSearchParams({ to: "2026-01-01T00:00:00.000Z", q: "a b&c/é" });
    await client(p.fetch).call("GET", "/providers/01JPX402000000000000000001/transactions", { query }, Any);
    const s = p.seen[0]!;
    expect(s.url.search.slice(1)).toBe(query.toString());
    expect(await bindingProblem(s)).toBeNull();
    expect((s.claims["tk_request"] as { headers: string[] }).headers).toEqual(["x-px402-nonce"]);
    expect(s.headers.get("x-px402-nonce")).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(s.headers.has("content-type")).toBe(false);
  });

  test("a POST with a body binds content-type, the nonce and the exact bytes", async () => {
    const p = platform(() => Response.json({ ok: true }, { status: 201 }));
    await client(p.fetch).call("POST", "/orgs", { body: { slug: "acme", name: "Acmé" } }, Any);
    const s = p.seen[0]!;
    expect(Buffer.from(s.body).toString("utf8")).toBe('{"slug":"acme","name":"Acmé"}');
    expect((s.claims["tk_request"] as { headers: string[] }).headers).toEqual(["content-type", "x-px402-nonce"]);
    expect(await bindingProblem(s)).toBeNull();
  });

  test("the empty-body POST /me sends no body and no content-type; each call gets a fresh nonce and its own mint", async () => {
    const p = platform(() => Response.json({}));
    const mintsBefore = tk.mints.length;
    const started = Math.floor(Date.now() / 1000);
    await client(p.fetch).call("POST", "/me", {}, Any);
    await client(p.fetch).call("POST", "/me", {}, Any);
    const [a, b] = p.seen;
    expect(a!.body.length).toBe(0);
    expect(a!.headers.has("content-type")).toBe(false);
    expect(await bindingProblem(a!)).toBeNull();
    expect(a!.headers.get("x-px402-nonce")).not.toBe(b!.headers.get("x-px402-nonce"));
    const mints = tk.mints.slice(mintsBefore);
    expect(mints).toHaveLength(2);
    expect(mints[0]!.audience).toBe(BASE);
    expect(mints[0]!.organizationId).toBe(SUB_ORG);
    expect(mints[0]!.params.subject).toBe(USER);
    expect(mints[0]!.params.timeToLiveSeconds).toBe(String(MINT_TTL_SECONDS));
    expect(Number(mints[0]!.params.issuedAt)).toBeGreaterThanOrEqual(started);
  });

  test("adminCall fetches a challenge and binds it as the next call's nonce", async () => {
    const challenge = "c".repeat(30);
    const p = platform((s) =>
      s.url.pathname === "/admin/challenge"
        ? Response.json({ challenge, expiresAt: new Date(Date.now() + 60_000).toISOString() })
        : Response.json({ subjectType: "org", subjectId: "x", status: "approved" }),
    );
    await client(p.fetch).adminCall("POST", "/admin/orgs/01JPX402000000000000000000/approve", { body: {} }, Any);
    expect(p.seen.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([
      "POST /admin/challenge",
      "POST /admin/orgs/01JPX402000000000000000000/approve",
    ]);
    expect(p.seen[1]!.headers.get("x-px402-nonce")).toBe(challenge);
    for (const s of p.seen) expect(await bindingProblem(s)).toBeNull();
  });

  test("errors carry the server code and trace id; odd bodies get their own codes", async () => {
    const body = { error: { code: "NOT_FOUND", message: "Not found", traceId: TRACE, retryable: false } };
    const notFound = platform(() => Response.json(body, { status: 404 }));
    const e = await client(notFound.fetch)
      .call("GET", "/orgs/x", {}, Any)
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PlatformApiError);
    expect(e).toMatchObject({ status: 404, code: "NOT_FOUND", traceId: TRACE });
    expect((e as Error).message).toBe(`Not found (trace ${TRACE})`);

    const html = platform(() => new Response("<html>bad gateway</html>", { status: 502, headers: { "x-request-id": TRACE } }));
    await expect(client(html.fetch).call("GET", "/orgs/x", {}, Any)).rejects.toMatchObject({ code: "PLATFORM_HTTP_502", traceId: TRACE });

    const wrong = platform(() => Response.json({ unexpected: true }));
    await expect(client(wrong.fetch).call("GET", "/orgs/x", {}, z.strictObject({ id: z.string() }))).rejects.toMatchObject({
      code: "PLATFORM_BAD_RESPONSE",
    });
    await expect(client(wrong.fetch).call("GET", "/orgs?x=1", {}, Any)).rejects.toThrow("carry no query");
  });

  test("a Turnkey refusal stops the call before anything reaches the platform", async () => {
    const other = await generateTurnkeyApiKey();
    const p = platform(() => Response.json({}));
    const c = createPlatformClient({
      baseUrl: BASE,
      turnkeyUrl: "https://api.turnkey.test",
      identity: { subOrgId: SUB_ORG, userId: USER, key: other.key },
      fetch: p.fetch,
    });
    await expect(c.call("POST", "/me", {}, Any)).rejects.toThrow("answered 401");
    expect(p.seen).toHaveLength(0);
  });
});

describe("CLI platform commands against a fake platform", () => {
  const home = mkdtempSync(join(tmpdir(), "px402-pc-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const PASS = "a long enough passphrase";

  function io(
    p: { fetch: typeof fetch },
    answers: string[] = [],
    env: Record<string, string> = {},
  ): CliIo & { out: string[]; secrets: string[] } {
    const out: string[] = [];
    const secrets: string[] = [];
    return {
      env: {
        PX402_HOME: home,
        PX402_PROFILE: "cli",
        PX402_PASSPHRASE: PASS,
        PX402_PLATFORM_URL: BASE,
        PX402_TURNKEY_API_URL: "https://api.turnkey.test",
        ...env,
      },
      out,
      secrets,
      print: (l) => void out.push(l),
      secret: async (q) => {
        secrets.push(q);
        return PASS;
      },
      line: async () => answers.shift() ?? "",
      fetch: p.fetch,
    };
  }

  beforeAll(async () => {
    await importTurnkeyIdentity({
      home,
      profile: "cli",
      subOrgId: SUB_ORG,
      userId: USER,
      publicKeyHex: key.publicKey,
      privateKeyHex: privateHex,
      passphrase: PASS,
      scryptN: 2 ** 12,
    });
  });

  test("me prints the user and memberships", async () => {
    const p = platform(() => Response.json({ userId: "01JPX402000000000000000009", subOrgId: SUB_ORG, isAdmin: false, memberships: [] }));
    const a = io(p);
    expect(await runCli(["me"], a)).toBe(0);
    expect(a.out.join("\n")).toContain(`sub-org       ${SUB_ORG}`);
    expect(p.seen[0]!.url.pathname).toBe("/me");
  });

  test("domain add prints the record and says to publish it before the first check", async () => {
    const now = new Date().toISOString();
    const domain = {
      id: "01JPX402000000000000000D01",
      orgId: "01JPX402000000000000000001",
      hostname: "api.example.com",
      status: "pending",
      tokenExpiresAt: now,
      verifiedAt: null,
      lastCheckedAt: null,
      lastOkAt: null,
      failureCount: 0,
      createdAt: now,
    };
    const txtValue = `px402-verify=${"t".repeat(22)}`;
    const p = platform(() => Response.json({ domain, txtName: "_px402-challenge.api.example.com", txtValue }, { status: 201 }));
    const a = io(p);
    expect(await runCli(["provider", "domain", "add", "api.example.com", "--org", "01JPX402000000000000000001"], a)).toBe(0);
    const out = a.out.join("\n");
    expect(out).toContain(`TXT value     ${txtValue}`);
    expect(out).toContain("wait until it resolves");
    expect(out).toContain("Do not check before publishing");
    expect(out).toContain("negative TTL");
  });

  test("earnings defaults to the last 30 days and signs that query", async () => {
    const p = platform(() => Response.json({ days: [], totals: { paidCount: 0, revenueBase: "0", rejectedCount: 0 } }));
    expect(await runCli(["provider", "earnings", "--provider", "01JPX402000000000000000001", "--to", "2026-03-30"], io(p))).toBe(0);
    expect(p.seen[0]!.url.search).toBe("?from=2026-03-01&to=2026-03-30");
    expect(await bindingProblem(p.seen[0]!)).toBeNull();
  });

  test("admin commands refuse to run with PX402_PASSPHRASE set, and prompt for it once it is unset", async () => {
    const p = platform((s) =>
      s.url.pathname === "/admin/challenge"
        ? Response.json({ challenge: "d".repeat(22), expiresAt: new Date(Date.now() + 60_000).toISOString() })
        : Response.json({ subjectType: "provider", subjectId: "01JPX402000000000000000001", status: "suspended" }),
    );
    const argv = ["admin", "suspend", "provider", "01JPX402000000000000000001", "--reason", "abuse report"];
    const withEnv = io(p);
    await expect(runCli(argv, withEnv)).rejects.toMatchObject({ code: "SDK_CONFIG_INVALID" });
    expect([withEnv.secrets, p.seen]).toEqual([[], []]);

    const prompted = io(p);
    const { PX402_PASSPHRASE: _unset, ...unsetEnv } = prompted.env;
    const a = { ...prompted, env: unsetEnv };
    expect(await runCli(argv, a)).toBe(0);
    expect(a.secrets).toEqual(["Passphrase: "]);
    expect(p.seen[1]!.url.pathname).toBe("/admin/providers/01JPX402000000000000000001/suspend");
    expect(JSON.parse(Buffer.from(p.seen[1]!.body).toString())).toEqual({ reason: "abuse report" });
    expect(a.out.at(-1)).toBe("provider 01JPX402000000000000000001 is now suspended");
    const user = io(p);
    await runCli(["me"], user).catch(() => 1);
    expect(user.secrets).toEqual([]);
  });

  test("receiver import: reads the Turnkey wallet, asks, and seals r||s to the import key", async () => {
    const importKey = generateKeyPairSync("x25519");
    const importPublic = Buffer.from(importKey.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const fingerprint = await fingerprintOfBytes(new Uint8Array(importPublic));
    let posted: { sessionId: string; exportFile: { epk: string; iv: string; ct: string } } | undefined;
    const p = platform((s) => {
      if (s.url.pathname.endsWith("/receiver/prepare"))
        return Response.json({
          sessionId: "s".repeat(22),
          publicKey: importPublic.toString("base64url"),
          fingerprint,
          walletAddress: tk.walletAddress,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        });
      posted = JSON.parse(Buffer.from(s.body).toString()) as typeof posted;
      return Response.json({ walletAddress: tk.walletAddress, shieldedAddress: SHIELDED });
    });

    const declined = io(p, ["no"]);
    expect(await runCli(["provider", "receiver", "import", "--provider", "01JPX402000000000000000001"], declined)).toBe(1);
    expect(declined.out.join("\n")).toContain(fingerprint.join(" "));
    expect(posted).toBeUndefined();

    const a = io(p, ["yes"]);
    expect(await runCli(["provider", "receiver", "import", "--provider", "01JPX402000000000000000001"], a)).toBe(0);
    const prepare = p.seen.at(-2)!;
    expect(JSON.parse(Buffer.from(prepare.body).toString())).toEqual({ walletAddress: tk.walletAddress });
    expect(posted?.sessionId).toBe("s".repeat(22));

    // Open the export the way the server does and check it holds the wallet's derivation signature.
    const file = posted!.exportFile;
    const epk = Buffer.from(file.epk, "base64url");
    const priv = createPrivateKey({ key: importKey.privateKey.export({ format: "jwk" }), format: "jwk" });
    const peer = { key: { kty: "OKP", crv: "X25519", x: file.epk }, format: "jwk" } as const;
    const shared = diffieHellman({ privateKey: priv, publicKey: (await import("node:crypto")).createPublicKey(peer) });
    const k = Buffer.from(hkdfSync("sha256", shared, Buffer.concat([epk, importPublic]), SEED_IMPORT_INFO, 32));
    const ct = Buffer.from(file.ct, "base64url");
    const d = createDecipheriv("aes-256-gcm", k, Buffer.from(file.iv, "base64url"));
    d.setAAD(importPublic);
    d.setAuthTag(ct.subarray(ct.length - 16));
    const plain = JSON.parse(Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]).toString()) as Record<string, string>;
    expect(plain["walletAddress"]).toBe(tk.walletAddress);
    expect(Buffer.from(plain["seed"] ?? "", "base64")).toHaveLength(64);
    expect(plain["shieldedAddress"]?.length).toBeGreaterThan(100);
    expect(tk.paths).toContain("/public/v1/submit/sign_raw_payload");
  });

  test("routes import refuses an invalid contract locally, before any network call", async () => {
    const p = platform(() => Response.json({}));
    const file = join(home, "routes.json");
    writeFileSync(file, JSON.stringify({ version: 1, routes: [{ key: "a", method: "GET", path: "/x/../y", price: 5000, asset: "USDC" }] }));
    await expect(runCli(["provider", "routes", "import", file, "--provider", "01JPX402000000000000000001"], io(p))).rejects.toMatchObject({
      code: "SDK_CONFIG_INVALID",
    });
    expect(p.seen).toHaveLength(0);
  });
});
