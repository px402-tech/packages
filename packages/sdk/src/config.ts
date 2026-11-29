// file: packages/sdk/src/config.ts
// Agent SDK config. The SDK never reads server env. Optional beyond what paying needs:
// PX402_HELIUS_WS_URL, PX402_INDEXER_URL, PX402_PROVER_URL (createSprClient takes explicit URLs; the last two default to
// the Helius /v1/spr URL for the network) and PX402_HELIUS_API_KEY becoming optional (the RPC URL already embeds it).
// PX402_PLATFORM_URL and PX402_TURNKEY_API_URL are for the provider and admin commands, and
// PX402_MAX_IN_FLIGHT_PAYMENTS is createPaidFetch's maxInFlightPayments.
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BaseUnitsSchema } from "@px402-tech/types";
import { AgentError } from "./errors";
import { parseOriginPattern } from "./origin-match";

/**
 * Helius serves the Rings indexer and prover together at /v1/spr, keyed by the agent's own Helius API key; it is the only
 * supported way to reach either (helius-labs/privacy-rings #621, 2026-11-13). The result embeds the key: never log it.
 */
export function heliusSprUrl(network: "devnet" | "mainnet", apiKey: string): string {
  return `https://${network}.helius-rpc.com/v1/spr?api-key=${encodeURIComponent(apiKey)}`;
}

/** Mint of the asset each network pays in (USDC, 6 decimals). */
export const USDC_MINT = {
  devnet: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  mainnet: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
} as const;

const AgentSdkConfigObject = z.object({
  PX402_PROFILE: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,31}$/)
    .default("default"),
  PX402_HOME: z.string().min(1).default(join(homedir(), ".px402")),
  PX402_HELIUS_API_KEY: z.string().min(1).optional(), // the agent's own key
  PX402_HELIUS_RPC_URL: z.url(),
  PX402_HELIUS_WS_URL: z.url().optional(), // derived from the RPC URL (https to wss) when absent
  PX402_INDEXER_URL: z.url().optional(),
  PX402_PROVER_URL: z.url().optional(),
  PX402_NETWORK: z.enum(["devnet", "mainnet"]),
  PX402_PASSPHRASE: z.string().min(12).optional(), // interactive prompt otherwise
  PX402_CAP_PER_REQUEST_BASE: BaseUnitsSchema.optional(),
  PX402_CAP_DAILY_BASE: BaseUnitsSchema.optional(),
  PX402_CAP_TOTAL_BASE: BaseUnitsSchema.optional(),
  PX402_MAX_PRICE_BASE: BaseUnitsSchema, // refuse any 402 above this, independent of caps
  PX402_ALLOWED_ORIGINS: z
    .string()
    .optional()
    .transform((v) =>
      v === undefined
        ? undefined
        : v
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0),
    )
    .superRefine((list, ctx) => {
      // A malformed wildcard is a config error at load, not an origin that silently never matches.
      for (const entry of list ?? []) {
        try {
          parseOriginPattern(entry);
        } catch (e) {
          ctx.addIssue({ code: "custom", message: (e as Error).message });
        }
      }
    }),
  PX402_USER_AGENT: z.string().min(1).default("px402"), // fixed generic user agent
  PX402_MAX_IN_FLIGHT_PAYMENTS: z.coerce.number().int().min(1).max(64).default(4), // transfers built at once
  // The public platform host; the edge maps it to /platform on the origin, and its origin is the Mint JWT audience.
  PX402_PLATFORM_URL: z.url().default("https://devnet.platform.px402.tech"),
  PX402_TURNKEY_API_URL: z.url().default("https://api.turnkey.com"),
  // Hosted mode: the px402 MCP connector this CLI signs in to (`px402 hosted`).
  PX402_MCP_URL: z.url().default("https://devnet.mcp.px402.tech/mcp"),
  // The OAuth client id: a metadata document URL. Unset, the devnet connector uses px402's own (cli-client.ts) and
  // any other connector gets a self-registered client.
  PX402_MCP_CLIENT_ID: z.url({ protocol: /^https$/ }).optional(),
});

export const AgentSdkConfigSchema = AgentSdkConfigObject.superRefine((c, ctx) => {
  const { PX402_CAP_PER_REQUEST_BASE: per, PX402_CAP_DAILY_BASE: daily, PX402_CAP_TOTAL_BASE: total } = c;
  if (per !== undefined && daily !== undefined && per > daily) {
    ctx.addIssue({ code: "custom", path: ["PX402_CAP_PER_REQUEST_BASE"], message: "per-request cap exceeds daily cap" });
  }
  if (daily !== undefined && total !== undefined && daily > total) {
    ctx.addIssue({ code: "custom", path: ["PX402_CAP_DAILY_BASE"], message: "daily cap exceeds total cap" });
  }
});
export type AgentSdkConfig = z.infer<typeof AgentSdkConfigSchema>;

/** What commands that never touch the network need (`init`, `address`, `owner *`). */
export const LocationConfigSchema = AgentSdkConfigObject.pick({ PX402_PROFILE: true, PX402_HOME: true, PX402_PASSPHRASE: true });
export type LocationConfig = z.infer<typeof LocationConfigSchema>;

/** What wallet commands need. Caps and the price ceiling belong to `pay`, so `init` and `deposit` do not demand them. */
export const WalletConfigSchema = AgentSdkConfigObject.pick({
  PX402_PROFILE: true,
  PX402_HOME: true,
  PX402_HELIUS_API_KEY: true,
  PX402_HELIUS_RPC_URL: true,
  PX402_HELIUS_WS_URL: true,
  PX402_INDEXER_URL: true,
  PX402_PROVER_URL: true,
  PX402_NETWORK: true,
  PX402_PASSPHRASE: true,
});
export type WalletConfig = z.infer<typeof WalletConfigSchema>;

/** What `identity`, `me`, `provider` and `admin` need: the profile, the platform and Turnkey. No Solana RPC. */
export const PlatformCliConfigSchema = AgentSdkConfigObject.pick({
  PX402_PROFILE: true,
  PX402_HOME: true,
  PX402_PASSPHRASE: true,
  PX402_PLATFORM_URL: true,
  PX402_TURNKEY_API_URL: true,
});
export type PlatformCliConfig = z.infer<typeof PlatformCliConfigSchema>;

/** What `px402 hosted` needs: where hosted.json lives and the connector. No profile, key or passphrase. */
export const HostedCliConfigSchema = AgentSdkConfigObject.pick({ PX402_HOME: true, PX402_MCP_URL: true, PX402_MCP_CLIENT_ID: true });
export type HostedCliConfig = z.infer<typeof HostedCliConfigSchema>;

/** An empty value counts as unset, as on the server. */
function dropEmpty(source: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(source).filter((kv): kv is [string, string] => kv[1] !== undefined && kv[1].trim() !== ""));
}

export function loadWalletConfig(source: Record<string, string | undefined> = process.env): WalletConfig {
  const result = WalletConfigSchema.safeParse(dropEmpty(source));
  if (!result.success) throw new AgentError("SDK_CONFIG_INVALID", z.prettifyError(result.error));
  return result.data;
}

export function loadLocationConfig(source: Record<string, string | undefined> = process.env): LocationConfig {
  const result = LocationConfigSchema.safeParse(dropEmpty(source));
  if (!result.success) throw new AgentError("SDK_CONFIG_INVALID", z.prettifyError(result.error));
  return result.data;
}

export function loadPlatformCliConfig(source: Record<string, string | undefined> = process.env): PlatformCliConfig {
  const result = PlatformCliConfigSchema.safeParse(dropEmpty(source));
  if (!result.success) throw new AgentError("SDK_CONFIG_INVALID", z.prettifyError(result.error));
  return result.data;
}

export function loadAgentSdkConfig(source: Record<string, string | undefined> = process.env): AgentSdkConfig {
  const result = AgentSdkConfigSchema.safeParse(dropEmpty(source));
  if (!result.success) throw new AgentError("SDK_CONFIG_INVALID", z.prettifyError(result.error));
  return result.data;
}

export interface ResolvedEndpoints {
  readonly rpcUrl: string;
  readonly wsUrl: string;
  readonly indexerUrl: string;
  readonly proverUrl: string;
}

const apiKeyOf = (url: string): string | undefined =>
  URL.canParse(url) ? (new URL(url).searchParams.get("api-key") ?? undefined) : undefined;

export function resolveEndpoints(
  c: Pick<
    WalletConfig,
    "PX402_NETWORK" | "PX402_HELIUS_API_KEY" | "PX402_HELIUS_RPC_URL" | "PX402_HELIUS_WS_URL" | "PX402_INDEXER_URL" | "PX402_PROVER_URL"
  >,
): ResolvedEndpoints {
  // The agent's key: PX402_HELIUS_API_KEY, or the api-key the Helius RPC URL already carries. Looked up only when a
  // default is needed, and never by throwing: an unparseable RPC URL is reported by the client that uses it.
  const needsDefault = c.PX402_INDEXER_URL === undefined || c.PX402_PROVER_URL === undefined;
  const apiKey = needsDefault ? (c.PX402_HELIUS_API_KEY ?? apiKeyOf(c.PX402_HELIUS_RPC_URL)) : undefined;
  const sprUrl = apiKey === undefined || apiKey === "" ? undefined : heliusSprUrl(c.PX402_NETWORK, apiKey);
  const indexerUrl = c.PX402_INDEXER_URL ?? sprUrl;
  const proverUrl = c.PX402_PROVER_URL ?? sprUrl;
  if (indexerUrl === undefined || proverUrl === undefined)
    throw new AgentError(
      "SDK_CONFIG_INVALID",
      "set PX402_HELIUS_API_KEY (or an api-key in PX402_HELIUS_RPC_URL), or both PX402_INDEXER_URL and PX402_PROVER_URL",
    );
  const ws = c.PX402_HELIUS_WS_URL ?? c.PX402_HELIUS_RPC_URL.replace(/^http/, "ws");
  return { rpcUrl: c.PX402_HELIUS_RPC_URL, wsUrl: ws, indexerUrl, proverUrl };
}

export function loadHostedCliConfig(source: Record<string, string | undefined> = process.env): HostedCliConfig {
  const result = HostedCliConfigSchema.safeParse(dropEmpty(source));
  if (!result.success) throw new AgentError("SDK_CONFIG_INVALID", z.prettifyError(result.error));
  return result.data;
}
