// file: packages/sdk/src/platform-client.ts
// Client for the /platform API. Every call mints a Turnkey Mint JWT bound to exactly the request it sends: the
// method, the path relative to /platform (the edge prepends /platform), the raw query, the body bytes and the
// content-type and x-px402-nonce headers. The bytes and headers that were bound are the ones sent. No telemetry.
import { z } from "zod";
import {
  AdminChallengeResponseSchema,
  ErrorBodySchema,
  activityResultField,
  mintJwtActivity,
  turnkeyCall,
  type TurnkeyApiKey,
} from "@px402-tech/types";

/** The CLI mints short tokens: one request each, and the server refuses a lifetime over 300 s anyway. */
export const MINT_TTL_SECONDS = 60;
const NONCE_HEADER = "x-px402-nonce";

export class PlatformApiError extends Error {
  readonly status: number;
  /** The server's ErrorBody code, or PLATFORM_HTTP_<status> when the body was not one. */
  readonly code: string;
  readonly traceId: string | null;
  constructor(status: number, code: string, message: string, traceId: string | null) {
    super(`${message}${traceId === null ? "" : ` (trace ${traceId})`}`);
    this.name = "PlatformApiError";
    this.status = status;
    this.code = code;
    this.traceId = traceId;
  }
}

export interface PlatformCallOptions {
  readonly query?: URLSearchParams;
  readonly body?: unknown;
  /** Defaults to 16 random bytes; admin actions pass the server's challenge here. */
  readonly nonce?: string;
}

export interface PlatformClient {
  call<T>(method: string, path: string, opts: PlatformCallOptions, schema: z.ZodType<T>): Promise<T>;
  /** Fetches a one-shot admin challenge, then makes the call with it as the bound nonce: two mints per admin action. */
  adminCall<T>(method: string, path: string, opts: Omit<PlatformCallOptions, "nonce">, schema: z.ZodType<T>): Promise<T>;
}

export interface PlatformClientOptions {
  /** Public platform URL, for example https://devnet.platform.px402.tech. Its origin is the Mint JWT audience. */
  readonly baseUrl: string;
  readonly turnkeyUrl: string;
  readonly identity: { readonly subOrgId: string; readonly userId: string; readonly key: TurnkeyApiKey };
  readonly fetch?: typeof fetch;
  /** Used for the Turnkey calls only; defaults to `fetch`. */
  readonly turnkeyFetch?: typeof fetch;
  readonly now?: () => number;
}

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

export function createPlatformClient(opts: PlatformClientOptions): PlatformClient {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const audience = new URL(baseUrl).origin;
  const doFetch = opts.fetch ?? fetch;
  const tkFetch = opts.turnkeyFetch ?? doFetch;
  const now = opts.now ?? Date.now;

  async function mint(
    method: string,
    path: string,
    query: string,
    headers: readonly (readonly [string, string])[],
    body: Uint8Array,
  ): Promise<string> {
    const ms = now();
    const activity = await mintJwtActivity({
      subOrgId: opts.identity.subOrgId,
      userId: opts.identity.userId,
      audience,
      method,
      path,
      query,
      headers,
      body,
      ttlSeconds: MINT_TTL_SECONDS,
      issuedAtSec: Math.floor(ms / 1000),
      timestampMs: ms,
    });
    const res = await turnkeyCall({
      baseUrl: opts.turnkeyUrl,
      path: "/public/v1/submit/mint_jwt",
      body: activity,
      key: opts.identity.key,
      fetch: tkFetch,
    });
    const jwt = activityResultField(res, "mintJwtResult", "jwt");
    if (typeof jwt !== "string" || jwt.split(".").length !== 3) throw new Error("Turnkey mint_jwt returned no JWT");
    return jwt;
  }

  async function call<T>(method: string, path: string, o: PlatformCallOptions, schema: z.ZodType<T>): Promise<T> {
    if (!path.startsWith("/") || path.includes("?")) throw new Error(`platform path must start with / and carry no query: ${path}`);
    const body = o.body === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(o.body));
    const nonce = o.nonce ?? base64url(crypto.getRandomValues(new Uint8Array(16)));
    const query = o.query?.toString() ?? "";
    const headers: [string, string][] = o.body === undefined ? [] : [["content-type", "application/json"]];
    headers.push([NONCE_HEADER, nonce]);
    const token = await mint(method, path, query, headers, body);
    const res = await doFetch(`${baseUrl}${path}${query === "" ? "" : `?${query}`}`, {
      method,
      headers: [...headers, ["authorization", `Bearer ${token}`]],
      ...(o.body === undefined ? {} : { body }),
      redirect: "error",
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const err = ErrorBodySchema.safeParse(json);
      if (err.success) throw new PlatformApiError(res.status, err.data.error.code, err.data.error.message, err.data.error.traceId);
      throw new PlatformApiError(
        res.status,
        `PLATFORM_HTTP_${res.status}`,
        `platform answered ${res.status}`,
        res.headers.get("x-request-id"),
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success)
      throw new PlatformApiError(
        res.status,
        "PLATFORM_BAD_RESPONSE",
        `unexpected response from ${method} ${path}: ${z.prettifyError(parsed.error)}`,
        res.headers.get("x-request-id"),
      );
    return parsed.data;
  }

  return {
    call,
    async adminCall(method, path, o, schema) {
      const { challenge } = await call("POST", "/admin/challenge", {}, AdminChallengeResponseSchema);
      return call(method, path, { ...o, nonce: challenge }, schema);
    },
  };
}
