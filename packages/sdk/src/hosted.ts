// file: packages/sdk/src/hosted.ts
// Hosted mode: the CLI as one more client of the px402 MCP connector, like Claude or Cursor. The hosted agent's keys,
// caps and balances live on the server; this machine holds no wallet key and no passphrase, only the revocable OAuth
// grant in PX402_HOME/hosted.json (0600). Sign-in is the connector's own: dynamic client registration as a public
// client, PKCE S256, a 127.0.0.1 redirect, the px402 sign-in and consent page in the browser. Every command is then one
// MCP tools/call, so the CLI can do exactly what the connector allows and nothing more: caps only go down here.
// No telemetry, and no token is ever printed.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { AgentError } from "./errors";
import { callbackPage, type CallbackPageKind } from "./hosted-page";

export const DEFAULT_MCP_URL = "https://devnet.mcp.px402.tech/mcp";
/** Shown on the consent page and stored on each hosted payment, so the owner can tell which app paid. */
export const HOSTED_CLIENT_NAME = "px402 CLI";
export const HOSTED_SCOPES = ["wallet:read", "wallet:pay"] as const;
/** A 2025-era protocol version: the origin answers those statelessly, with no initialize and no session id. */
const MCP_PROTOCOL_VERSION = "2025-06-18";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
/** Refresh a little before the hour runs out, so a call never leaves with a token that expires on the way. */
const REFRESH_EARLY_MS = 60_000;

const HostedSessionSchema = z.strictObject({
  v: z.literal(1),
  mcpUrl: z.url(),
  issuer: z.url(),
  tokenEndpoint: z.url(),
  revocationEndpoint: z.url().nullable(),
  clientId: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).nullable(),
  /** Unix milliseconds. */
  expiresAt: z.number().int(),
  scope: z.string(),
});
export type HostedSession = z.infer<typeof HostedSessionSchema>;

export const hostedSessionPath = (home: string): string => join(home, "hosted.json");

export function readHostedSession(home: string): HostedSession | null {
  let raw: string;
  try {
    raw = readFileSync(hostedSessionPath(home), "utf8");
  } catch (cause) {
    if ((cause as { code?: string }).code === "ENOENT") return null;
    throw cause;
  }
  const parsed = HostedSessionSchema.safeParse(JSON.parse(raw));
  if (!parsed.success)
    throw new AgentError("SDK_HOSTED_SIGNED_OUT", `${hostedSessionPath(home)} is not a hosted sign-in; run \`px402 hosted login\``);
  return parsed.data;
}

/** Written to a temporary name and renamed, so a crash mid-write never leaves half a grant behind. */
export function writeHostedSession(home: string, session: HostedSession): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = hostedSessionPath(home);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export const deleteHostedSession = (home: string): void => rmSync(hostedSessionPath(home), { force: true });

interface ServerMetadata {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string;
  readonly revocationEndpoint: string | null;
}

const ProtectedResourceSchema = z.object({ resource: z.string(), authorization_servers: z.array(z.url()).min(1) });
const AuthServerSchema = z.object({
  issuer: z.url(),
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  registration_endpoint: z.url(),
  revocation_endpoint: z.url().optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
});
const TokenSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().refine((t) => t.toLowerCase() === "bearer", "token_type must be Bearer"),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
});
const OAuthErrorSchema = z.object({ error: z.string(), error_description: z.string().optional() });

const failed = (message: string, cause?: unknown): AgentError =>
  new AgentError("SDK_HOSTED_SIGNIN_FAILED", message, cause === undefined ? {} : { cause });

async function getJson<T>(f: typeof fetch, url: string, schema: z.ZodType<T>, what: string): Promise<T> {
  const res = await f(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw failed(`${what} answered HTTP ${res.status} (${url})`);
  const parsed = schema.safeParse(await res.json());
  if (!parsed.success) throw failed(`${what} is not valid (${url})`);
  return parsed.data;
}

/** RFC 9728 then RFC 8414, starting from the MCP URL alone, the way MCP clients find the authorization server. */
async function discover(f: typeof fetch, mcpUrl: string): Promise<ServerMetadata> {
  const mcp = new URL(mcpUrl);
  const prm = await getJson(
    f,
    `${mcp.origin}/.well-known/oauth-protected-resource${mcp.pathname}`,
    ProtectedResourceSchema,
    "Resource metadata",
  );
  const issuer = prm.authorization_servers[0] as string;
  const as = await getJson(f, `${new URL(issuer).origin}/.well-known/oauth-authorization-server`, AuthServerSchema, "Server metadata");
  // A metadata document naming another issuer could send the code and verifier somewhere else (RFC 8414 3.3).
  if (as.issuer.replace(/\/$/, "") !== issuer.replace(/\/$/, "")) throw failed(`server metadata names issuer ${as.issuer}, not ${issuer}`);
  if (!(as.code_challenge_methods_supported ?? []).includes("S256")) throw failed("the server does not offer PKCE S256");
  return {
    issuer: as.issuer,
    authorizationEndpoint: as.authorization_endpoint,
    tokenEndpoint: as.token_endpoint,
    registrationEndpoint: as.registration_endpoint,
    revocationEndpoint: as.revocation_endpoint ?? null,
  };
}

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

async function postForm(f: typeof fetch, url: string, form: Record<string, string>): Promise<Response> {
  return f(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
  });
}

async function oauthErrorOf(res: Response): Promise<string> {
  const parsed = OAuthErrorSchema.safeParse(await res.json().catch(() => null));
  return parsed.success
    ? `${parsed.data.error}${parsed.data.error_description === undefined ? "" : `: ${parsed.data.error_description}`}`
    : `HTTP ${res.status}`;
}

function sessionFrom(
  meta: Pick<ServerMetadata, "issuer" | "tokenEndpoint" | "revocationEndpoint">,
  mcpUrl: string,
  clientId: string,
  token: z.infer<typeof TokenSchema>,
  now: number,
  fallbackScope: string,
  previousRefresh: string | null,
): HostedSession {
  return {
    v: 1,
    mcpUrl,
    issuer: meta.issuer,
    tokenEndpoint: meta.tokenEndpoint,
    revocationEndpoint: meta.revocationEndpoint,
    clientId,
    accessToken: token.access_token,
    // A refresh response may omit a new refresh token, and then the old one stays valid (RFC 6749 6).
    refreshToken: token.refresh_token ?? previousRefresh,
    expiresAt: now + token.expires_in * 1000,
    scope: token.scope ?? fallbackScope,
  };
}

export interface CallbackServer {
  readonly port: number;
  stop(): void;
}

/** Accepts one browser redirect on 127.0.0.1; the real CLI uses an HTTP server, tests can pass their own. */
export type CallbackListener = (handle: (url: URL) => Response) => CallbackServer | Promise<CallbackServer>;

/** node:http, which Node and Bun both provide. */
export const httpListener: CallbackListener = async (handle) => {
  const server = createServer((req, res) => {
    void (async () => {
      const response = handle(new URL(req.url ?? "/", "http://127.0.0.1"));
      const body = await response.text();
      // One answer per connection, so a browser's kept-alive socket cannot hold the CLI open after the sign-in.
      res.writeHead(response.status, { ...Object.fromEntries(response.headers), connection: "close" });
      res.end(body);
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  // A graceful stop: the page answering the browser still goes out when the sign-in ends on that same request.
  return {
    port: (server.address() as AddressInfo).port,
    stop: () => {
      server.close();
      server.closeIdleConnections();
    },
  };
};

const page = (kind: CallbackPageKind, connectorHost: string, status = 200): Response =>
  new Response(callbackPage(kind, connectorHost), {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });

export interface HostedLoginOptions {
  readonly home: string;
  readonly mcpUrl: string;
  /** Default both: wallet:read alone signs in for read-only commands. */
  readonly scopes?: readonly string[];
  /**
   * A Client ID Metadata Document URL (contracts/cli-client.ts) used as the client id, so the consent page shows its
   * domain as the verified publisher. Without one the CLI registers itself, and the page marks the name unverified.
   */
  readonly clientId?: string;
  readonly print: (line: string) => void;
  /** Opens the sign-in page; the URL is always printed too, for a machine without a browser. */
  readonly openUrl?: (url: string) => void;
  readonly fetch?: typeof fetch;
  readonly listen?: CallbackListener;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/** Dynamic registration (RFC 7591) as a public loopback client, for a connector the CLI has no metadata document for. */
async function registerClient(f: typeof fetch, meta: ServerMetadata, redirectUri: string, scope: string): Promise<string> {
  const reg = await f(meta.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: HOSTED_CLIENT_NAME,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope,
    }),
  });
  if (!reg.ok) throw failed(`client registration failed: ${await oauthErrorOf(reg)}`);
  const parsed = z.object({ client_id: z.string().min(1) }).safeParse(await reg.json());
  if (!parsed.success) throw failed("client registration returned no client_id");
  return parsed.data.client_id;
}

/** The browser sign-in. Replaces any earlier hosted.json only once the new grant is in hand. */
export async function hostedLogin(opts: HostedLoginOptions): Promise<HostedSession> {
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const scope = (opts.scopes ?? HOSTED_SCOPES).join(" ");
  const meta = await discover(f, opts.mcpUrl);

  const state = base64url(randomBytes(16));
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());

  let settle: (r: { code: string } | { error: AgentError }) => void = () => undefined;
  const result = new Promise<{ code: string } | { error: AgentError }>((resolve) => (settle = resolve));
  const host = new URL(opts.mcpUrl).host;
  const listener = await (opts.listen ?? httpListener)((url) => {
    if (url.pathname !== "/callback") return new Response("Not found", { status: 404 });
    // Anything without our state is not the answer to this sign-in: ignore it and keep waiting for the real one.
    if (url.searchParams.get("state") !== state) return page("foreign", host, 400);
    const iss = url.searchParams.get("iss");
    if (iss !== null && iss.replace(/\/$/, "") !== meta.issuer.replace(/\/$/, "")) {
      settle({ error: failed(`the sign-in came back from ${iss}, not ${meta.issuer}`) });
      return page("refused", host, 400);
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    if (error !== null || code === null) {
      settle({
        error: failed(error === "access_denied" ? "sign-in was declined in the browser" : `sign-in failed: ${error ?? "no code returned"}`),
      });
      return page("declined", host);
    }
    settle({ code });
    return page("connected", host);
  });

  try {
    const redirectUri = `http://127.0.0.1:${listener.port}/callback`;
    const clientId = opts.clientId ?? (await registerClient(f, meta, redirectUri, scope));

    const authorize = new URL(meta.authorizationEndpoint);
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: opts.mcpUrl,
    }))
      authorize.searchParams.set(k, v);
    opts.print("Sign in to px402 in your browser to connect this CLI. If it did not open, visit:");
    opts.print(authorize.toString());
    opts.openUrl?.(authorize.toString());

    const timeout = new Promise<{ error: AgentError }>((resolve) => {
      const t = setTimeout(
        () => resolve({ error: failed("sign-in timed out; run `px402 hosted login` again") }),
        opts.timeoutMs ?? LOGIN_TIMEOUT_MS,
      );
      void result.finally(() => clearTimeout(t));
    });
    const answer = await Promise.race([result, timeout]);
    if ("error" in answer) throw answer.error;

    const res = await postForm(f, meta.tokenEndpoint, {
      grant_type: "authorization_code",
      code: answer.code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: opts.mcpUrl,
    });
    if (!res.ok) throw failed(`token exchange failed: ${await oauthErrorOf(res)}`);
    const token = TokenSchema.safeParse(await res.json());
    if (!token.success) throw failed("the token response is not valid");
    const session = sessionFrom(meta, opts.mcpUrl, clientId, token.data, now(), scope, null);
    writeHostedSession(opts.home, session);
    return session;
  } finally {
    listener.stop();
  }
}

const signedOut = (why: string): AgentError => new AgentError("SDK_HOSTED_SIGNED_OUT", `${why}; run \`px402 hosted login\``);

/** One refresh. invalid_grant is final (the grant was revoked or is past 30 days), so the file goes with it. */
async function refreshSession(f: typeof fetch, home: string, s: HostedSession, now: number): Promise<HostedSession> {
  if (s.refreshToken === null) {
    deleteHostedSession(home);
    throw signedOut("the hosted sign-in expired");
  }
  const res = await postForm(f, s.tokenEndpoint, {
    grant_type: "refresh_token",
    refresh_token: s.refreshToken,
    client_id: s.clientId,
    resource: s.mcpUrl,
  });
  if (!res.ok) {
    const why = await oauthErrorOf(res);
    if (why.startsWith("invalid_grant") || why.startsWith("invalid_client")) {
      deleteHostedSession(home);
      throw signedOut("the hosted sign-in was revoked or expired");
    }
    throw new AgentError("SDK_HOSTED_TOOL_FAILED", `could not refresh the hosted sign-in (${why}); try again shortly`);
  }
  const token = TokenSchema.safeParse(await res.json());
  if (!token.success) throw new AgentError("SDK_HOSTED_TOOL_FAILED", "the refresh response is not valid");
  const next = sessionFrom(s, s.mcpUrl, s.clientId, token.data, now, s.scope, s.refreshToken);
  writeHostedSession(home, next);
  return next;
}

const ToolErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string(), retryable: z.boolean().optional() }) });

/** A tool's own refusal (cap exceeded, unknown agent, ...), with the server's code. */
export class HostedToolError extends AgentError {
  readonly toolCode: string;
  readonly retryable: boolean;
  constructor(tool: string, code: string, message: string, retryable: boolean) {
    super("SDK_HOSTED_TOOL_FAILED", `${tool}: ${code}: ${message}`);
    this.name = "HostedToolError";
    this.toolCode = code;
    this.retryable = retryable;
  }
}

/** The JSON-RPC message from a JSON body or from the last matching `data:` event of an SSE body. */
async function rpcMessage(res: Response, id: number): Promise<{ result?: unknown; error?: { message?: string } }> {
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream")) {
    let found: { id?: unknown; result?: unknown; error?: { message?: string } } | undefined;
    for (const line of (await res.text()).split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        const msg = JSON.parse(line.slice(5).trim()) as { id?: unknown };
        if (msg.id === id) found = msg;
      } catch {
        // A partial or non-JSON event is not our answer.
      }
    }
    if (found === undefined) throw new AgentError("SDK_HOSTED_TOOL_FAILED", "the server's event stream carried no answer");
    return found;
  }
  return (await res.json()) as { result?: unknown; error?: { message?: string } };
}

export interface HostedClient {
  readonly session: HostedSession;
  /** Calls one connector tool and returns its structuredContent; a tool refusal throws HostedToolError. */
  call(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function openHostedClient(opts: { home: string; fetch?: typeof fetch; now?: () => number }): HostedClient {
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const loaded = readHostedSession(opts.home);
  if (loaded === null) throw signedOut("this machine is not signed in to px402 hosted");
  let session: HostedSession = loaded;
  let nextId = 1;

  const post = (s: HostedSession, id: number, tool: string, args: Record<string, unknown>): Promise<Response> =>
    f(s.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${s.accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args } }),
    });

  return {
    get session() {
      return session;
    },
    async call(tool, args) {
      if (session.expiresAt - REFRESH_EARLY_MS <= now()) session = await refreshSession(f, opts.home, session, now());
      const id = nextId++;
      let res = await post(session, id, tool, args);
      if (res.status === 401) {
        // The access token can be refused before its hour (an owner revoke ends every grant): refresh decides.
        session = await refreshSession(f, opts.home, session, now());
        res = await post(session, id, tool, args);
        if (res.status === 401) throw signedOut("the server refused the hosted sign-in");
      }
      if (res.status === 403)
        throw new AgentError(
          "SDK_HOSTED_SIGNED_OUT",
          `${tool} needs a scope this sign-in was not granted; run \`px402 hosted login\` and allow paying`,
        );
      if (!res.ok) throw new AgentError("SDK_HOSTED_TOOL_FAILED", `${tool}: the server answered HTTP ${res.status}`);
      const msg = await rpcMessage(res, id);
      if (msg.error !== undefined) throw new AgentError("SDK_HOSTED_TOOL_FAILED", `${tool}: ${msg.error.message ?? "protocol error"}`);
      const result = msg.result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        content?: { type: string; text?: string }[];
      };
      if (result.isError === true) {
        const text = result.content?.find((c) => c.type === "text")?.text ?? "";
        let detail: z.infer<typeof ToolErrorSchema>["error"] | undefined;
        try {
          detail = ToolErrorSchema.parse(JSON.parse(text)).error;
        } catch {
          detail = undefined;
        }
        if (detail === undefined) throw new HostedToolError(tool, "TOOL_ERROR", text.slice(0, 300) || "the tool failed", false);
        throw new HostedToolError(tool, detail.code, detail.message, detail.retryable ?? false);
      }
      if (result.structuredContent === undefined) throw new AgentError("SDK_HOSTED_TOOL_FAILED", `${tool}: no structured result`);
      return result.structuredContent;
    },
  };
}

/** Revokes the grant at the server (best effort) and removes hosted.json. True when the server confirmed it. */
export async function hostedLogout(opts: { home: string; fetch?: typeof fetch }): Promise<{ signedIn: boolean; revoked: boolean }> {
  const s = readHostedSession(opts.home);
  if (s === null) return { signedIn: false, revoked: false };
  let revoked = false;
  if (s.revocationEndpoint !== null) {
    try {
      const res = await postForm(opts.fetch ?? fetch, s.revocationEndpoint, {
        token: s.refreshToken ?? s.accessToken,
        token_type_hint: s.refreshToken === null ? "access_token" : "refresh_token",
        client_id: s.clientId,
      });
      revoked = res.ok;
    } catch {
      revoked = false;
    }
  }
  deleteHostedSession(opts.home);
  return { signedIn: true, revoked };
}

/** A fresh idempotency key for one intended payment: 16 to 64 of A-Z a-z 0-9 _ - (WalletIdempotencyKeySchema). */
export const newIdempotencyKey = (): string => `cli_${base64url(randomBytes(18))}`;
