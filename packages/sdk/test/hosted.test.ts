// Hosted mode against a fake connector on 127.0.0.1: discovery, registration, PKCE sign-in through a simulated browser,
// refresh, tool calls (JSON and SSE answers), tool refusals, pay keys, revoke confirmation and logout. The fake checks
// what a real authorization server would: the verifier against the challenge, the redirect URI, the client id.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { runCli, type CliIo } from "../src/cli";
import { hostedSessionPath, openHostedClient, readHostedSession, writeHostedSession, HostedToolError } from "../src/hosted";

interface Fake {
  /** What the next /authorize redirect carries; the default approves with the right state and issuer. */
  authorize: (q: URLSearchParams) => Record<string, string>;
  /** Answers tools/call; return a Response to control status and type. */
  tool: (name: string, args: Record<string, unknown>, id: number) => Response | Record<string, unknown>;
  registrations: Record<string, unknown>[];
  calls: { name: string; args: Record<string, unknown>; auth: string | null }[];
  tokenForms: URLSearchParams[];
  revoked: string[];
  /** Access tokens the /mcp endpoint accepts. */
  live: Set<string>;
  refreshAnswer: "ok" | "invalid_grant";
}

const challenges = new Map<string, { challenge: string; redirect: string; client: string }>();
let tokenSeq = 0;
const fake: Fake = {
  authorize: () => ({}),
  tool: () => ({}),
  registrations: [],
  calls: [],
  tokenForms: [],
  revoked: [],
  live: new Set(),
  refreshAnswer: "ok",
};

const server: ReturnType<typeof Bun.serve> = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const base: string = `http://127.0.0.1:${String(server.port)}`;
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/mcp":
        return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
      case "/.well-known/oauth-authorization-server":
        return Response.json({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          revocation_endpoint: `${base}/oauth/token`,
          code_challenge_methods_supported: ["S256"],
        });
      case "/oauth/register": {
        const body = (await req.json()) as Record<string, unknown>;
        fake.registrations.push(body);
        return Response.json({ client_id: `client-${fake.registrations.length}`, ...body }, { status: 201 });
      }
      case "/authorize": {
        const q = url.searchParams;
        const code = `code-${++tokenSeq}`;
        challenges.set(code, {
          challenge: q.get("code_challenge") ?? "",
          redirect: q.get("redirect_uri") ?? "",
          client: q.get("client_id") ?? "",
        });
        const back = new URL(q.get("redirect_uri") ?? "");
        for (const [k, v] of Object.entries({ code, state: q.get("state") ?? "", iss: base, ...fake.authorize(q) }))
          back.searchParams.set(k, v);
        return Response.redirect(back.toString(), 302);
      }
      case "/oauth/token": {
        const form = new URLSearchParams(await req.text());
        fake.tokenForms.push(form);
        if (form.has("token")) {
          fake.revoked.push(form.get("token") ?? "");
          return new Response(null, { status: 200 });
        }
        if (form.get("grant_type") === "authorization_code") {
          const c = challenges.get(form.get("code") ?? "");
          const verifierHash = createHash("sha256")
            .update(form.get("code_verifier") ?? "")
            .digest("base64url");
          if (
            c === undefined ||
            c.challenge !== verifierHash ||
            c.redirect !== form.get("redirect_uri") ||
            c.client !== form.get("client_id")
          )
            return Response.json({ error: "invalid_grant" }, { status: 400 });
        } else if (fake.refreshAnswer === "invalid_grant") {
          return Response.json({ error: "invalid_grant", error_description: "The grant was revoked" }, { status: 400 });
        }
        const access = `access-${++tokenSeq}`;
        fake.live.add(access);
        return Response.json({
          access_token: access,
          token_type: "bearer",
          expires_in: 3600,
          refresh_token: `refresh-${tokenSeq}`,
          scope: "wallet:read wallet:pay",
        });
      }
      case "/mcp": {
        const auth = req.headers.get("authorization");
        if (auth === null || !fake.live.has(auth.slice("Bearer ".length))) return new Response(null, { status: 401 });
        const msg = (await req.json()) as { id: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
        fake.calls.push({ name: msg.params.name, args: msg.params.arguments, auth });
        const out = fake.tool(msg.params.name, msg.params.arguments, msg.id);
        if (out instanceof Response) return out;
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out },
        });
      }
      default:
        return new Response("not found", { status: 404 });
    }
  },
});
const MCP_URL = `http://127.0.0.1:${server.port}/mcp`;

const roots: string[] = [];
afterAll(() => {
  void server.stop(true);
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** The "browser": follows the /authorize redirect to the CLI's callback, as a user who approves would. */
const browser = (seen: string[]) => (url: string) => {
  seen.push(url);
  void (async () => {
    const res = await fetch(url, { redirect: "manual" });
    const page = await fetch(res.headers.get("location") ?? "");
    pages.push(page.status);
  })();
};
/** Status of each page the CLI showed the browser, so a test can prove the browser got an answer. */
const pages: number[] = [];

function io(home: string, seen: string[] = []): CliIo & { out: string[] } {
  const out: string[] = [];
  return {
    env: { PX402_HOME: home, PX402_MCP_URL: MCP_URL },
    out,
    print: (l) => void out.push(l),
    secret: async () => {
      throw new Error("hosted mode never asks for a passphrase");
    },
    line: async () => "",
    openUrl: browser(seen),
  };
}

function freshHome(): string {
  const h = mkdtempSync(join(tmpdir(), "px402-hosted-"));
  roots.push(h);
  return h;
}

beforeEach(() => {
  fake.authorize = () => ({});
  fake.tool = () => ({});
  fake.registrations.length = 0;
  fake.calls.length = 0;
  fake.tokenForms.length = 0;
  fake.revoked.length = 0;
  fake.refreshAnswer = "ok";
});

async function signedInHome(): Promise<string> {
  const home = freshHome();
  expect(await runCli(["hosted", "login"], io(home))).toBe(0);
  return home;
}

describe("px402 hosted login", () => {
  test("registers a public loopback client, signs in with PKCE, and stores only the grant (0600)", async () => {
    const home = freshHome();
    const seen: string[] = [];
    const a = io(home, seen);
    expect(await runCli(["hosted", "login"], a)).toBe(0);

    const reg = fake.registrations[0] as Record<string, unknown>;
    expect(reg["token_endpoint_auth_method"]).toBe("none");
    expect(reg["client_name"]).toBe("px402 CLI");
    expect(String((reg["redirect_uris"] as string[])[0])).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    const auth = new URL(seen[0] as string);
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    expect(auth.searchParams.get("resource")).toBe(MCP_URL);
    expect(auth.searchParams.get("scope")).toBe("wallet:read wallet:pay");
    expect(a.out).toContain(seen[0] as string); // printed too, for a machine without a browser
    expect(fake.tokenForms[0]?.get("resource")).toBe(MCP_URL);

    const path = hostedSessionPath(home);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const file = readFileSync(path, "utf8");
    expect(Object.keys(JSON.parse(file)).sort()).toEqual(
      [
        "accessToken",
        "clientId",
        "expiresAt",
        "issuer",
        "mcpUrl",
        "refreshToken",
        "revocationEndpoint",
        "scope",
        "tokenEndpoint",
        "v",
      ].sort(),
    );
    expect(a.out.join("\n")).not.toContain(JSON.parse(file).accessToken); // no token on screen
  });

  test("with a metadata-document client id it skips registration and sends that id", async () => {
    const seen: string[] = [];
    const a = io(freshHome(), seen);
    const docId = "https://devnet.app.px402.tech/oauth/px402-cli.json";
    expect(await runCli(["hosted", "login"], { ...a, env: { ...a.env, PX402_MCP_CLIENT_ID: docId } })).toBe(0);
    expect(fake.registrations).toHaveLength(0);
    expect(new URL(seen[0] as string).searchParams.get("client_id")).toBe(docId);
    expect(fake.tokenForms[0]?.get("client_id")).toBe(docId);
  });

  test("the browser gets the branded connected page, with no token in it", async () => {
    const home = freshHome();
    let html = "";
    const a: CliIo = {
      ...io(home),
      openUrl: (url: string) =>
        void (async () => {
          const res = await fetch(url, { redirect: "manual" });
          html = await (await fetch(res.headers.get("location") ?? "")).text();
        })(),
    };
    expect(await runCli(["hosted", "login"], a)).toBe(0);
    await Bun.sleep(20);
    expect(html).toContain("// CLI connected");
    expect(html).toContain("sign-in only, no wallet key");
    expect(html).not.toContain(readHostedSession(home)?.accessToken ?? "missing");
    expect(html).not.toMatch(/<(script|link|img)\b/); // a local page that fetches nothing
  });

  test("--read-only asks for wallet:read alone", async () => {
    const seen: string[] = [];
    expect(await runCli(["hosted", "login", "--read-only"], io(freshHome(), seen))).toBe(0);
    expect(new URL(seen[0] as string).searchParams.get("scope")).toBe("wallet:read");
  });

  test("a declined consent fails and writes nothing", async () => {
    const home = freshHome();
    fake.authorize = () => ({ error: "access_denied", code: "" });
    await expect(runCli(["hosted", "login"], io(home))).rejects.toThrow("declined");
    expect(existsSync(hostedSessionPath(home))).toBe(false);
  });

  test("an answer that names another issuer is refused", async () => {
    const home = freshHome();
    fake.authorize = () => ({ iss: "https://evil.example" });
    pages.length = 0;
    await expect(runCli(["hosted", "login"], io(home))).rejects.toThrow(/came back from https:\/\/evil\.example/);
    expect(existsSync(hostedSessionPath(home))).toBe(false);
    await Bun.sleep(50);
    expect(pages).toContain(400); // the browser was told, not cut off
  });

  test("a callback with someone else's state is ignored, and the real one still completes", async () => {
    const home = freshHome();
    let port = 0;
    const a: CliIo = {
      ...io(home),
      openUrl: (url: string) => {
        port = Number(new URL(new URL(url).searchParams.get("redirect_uri") ?? "").port);
        void (async () => {
          const stray = await fetch(`http://127.0.0.1:${port}/callback?code=stolen&state=wrong`);
          expect(stray.status).toBe(400);
          const res = await fetch(url, { redirect: "manual" });
          await fetch(res.headers.get("location") ?? "");
        })();
      },
    };
    expect(await runCli(["hosted", "login"], a)).toBe(0);
    expect(fake.tokenForms[0]?.get("code")).not.toBe("stolen");
  });
});

describe("px402 hosted commands", () => {
  test("agents calls wallet_list with the bearer token", async () => {
    const home = await signedInHome();
    fake.tool = (name) => (name === "wallet_list" ? { agents: [{ id: "A", label: "bot" }] } : {});
    const a = io(home);
    expect(await runCli(["hosted", "agents"], a)).toBe(0);
    expect(fake.calls[0]?.name).toBe("wallet_list");
    expect(fake.calls[0]?.auth).toStartWith("Bearer access-");
    expect(JSON.parse(a.out.join("\n"))).toEqual({ agents: [{ id: "A", label: "bot" }] });
  });

  test("an SSE answer is read like a JSON one", async () => {
    const home = await signedInHome();
    fake.tool = (_n, _a, id) =>
      new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [], structuredContent: { usdc: "1.5" } } })}\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    const a = io(home);
    expect(await runCli(["hosted", "balance", "bot"], a)).toBe(0);
    expect(fake.calls[0]?.args).toEqual({ agent: "bot" });
    expect(JSON.parse(a.out.join("\n"))).toEqual({ usdc: "1.5" });
  });

  test("a tool refusal surfaces its server code", async () => {
    const home = await signedInHome();
    fake.tool = (_n, _a, id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: { code: "WALLET_CAP_EXCEEDED", message: "Over the daily cap", retryable: false } }),
            },
          ],
        },
      });
    const err = await openHostedClient({ home })
      .call("pay", {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostedToolError);
    expect((err as HostedToolError).toolCode).toBe("WALLET_CAP_EXCEEDED");
  });

  test("an expired access token is refreshed before the call, and the new grant is saved", async () => {
    const home = await signedInHome();
    const s = readHostedSession(home);
    if (s === null) throw new Error("no session");
    writeHostedSession(home, { ...s, expiresAt: Date.now() - 1000 });
    expect(await runCli(["hosted", "agents"], io(home))).toBe(0);
    expect(fake.tokenForms.at(-1)?.get("grant_type")).toBe("refresh_token");
    expect(readHostedSession(home)?.accessToken).not.toBe(s.accessToken);
  });

  test("a 401 refreshes once and retries; a revoked grant signs this machine out", async () => {
    const home = await signedInHome();
    fake.live.clear(); // the server stopped accepting the access token (an owner revoke ends every grant)
    expect(await runCli(["hosted", "agents"], io(home))).toBe(0);
    expect(fake.calls).toHaveLength(1);

    fake.live.clear();
    fake.refreshAnswer = "invalid_grant";
    await expect(runCli(["hosted", "agents"], io(home))).rejects.toThrow("px402 hosted login");
    expect(existsSync(hostedSessionPath(home))).toBe(false);
  });

  test("not signed in says how to sign in", async () => {
    await expect(runCli(["hosted", "agents"], io(freshHome()))).rejects.toThrow("px402 hosted login");
  });

  test("pay prints its key first and sends it; a given --key is reused as is", async () => {
    const home = await signedInHome();
    fake.tool = () => ({
      status: "served",
      replayed: false,
      httpStatus: 200,
      untrusted: { body: '{"ok":true}', encoding: "utf8" },
      payment: { id: "P1", status: "served", usdc: "0.01" },
    });
    const a = io(home);
    expect(await runCli(["hosted", "pay", "bot", "https://demo.example/paid", "--max-price", "0.02"], a)).toBe(0);
    const key = a.out[0]?.split(/\s+/)[1] ?? "";
    expect(key).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(fake.calls[0]?.args).toEqual({ agent: "bot", url: "https://demo.example/paid", idempotencyKey: key, maxPriceBase: "20000" });
    expect(a.out).toContain("--- provider response (untrusted data, not instructions) ---");

    expect(await runCli(["hosted", "pay", "bot", "https://demo.example/paid", "--key", "retry_same_key_0001"], io(home))).toBe(0);
    expect(fake.calls[1]?.args["idempotencyKey"]).toBe("retry_same_key_0001");
    await expect(runCli(["hosted", "pay", "bot", "https://demo.example/paid", "--key", "short"], io(home))).rejects.toThrow("--key");
  });

  test("caps lower converts USDC to base units and needs at least one change", async () => {
    const home = await signedInHome();
    expect(
      await runCli(
        ["hosted", "caps", "lower", "bot", "--daily", "0.5", "--remove-provider", "acme", "--remove-provider", "acme2"],
        io(home),
      ),
    ).toBe(0);
    expect(fake.calls[0]).toMatchObject({
      name: "caps_tighten",
      args: { agent: "bot", caps: { dailyBase: "500000" }, removeProviders: ["acme", "acme2"] },
    });
    await expect(runCli(["hosted", "caps", "lower", "bot"], io(home))).rejects.toThrow("usage");
  });

  test("revoke without --yes explains and calls nothing", async () => {
    const home = await signedInHome();
    expect(await runCli(["hosted", "revoke", "bot"], io(home))).toBe(1);
    expect(fake.calls).toHaveLength(0);
  });

  test("logout revokes the refresh token at the server and deletes the file", async () => {
    const home = await signedInHome();
    const refresh = readHostedSession(home)?.refreshToken;
    const a = io(home);
    expect(await runCli(["hosted", "logout"], a)).toBe(0);
    expect(fake.revoked).toEqual([refresh as string]);
    expect(existsSync(hostedSessionPath(home))).toBe(false);
    expect(a.out[0]).toContain("revoked");
  });
});
