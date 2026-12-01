// file: packages/sdk/src/hosted-cli.ts
// `px402 hosted ...`: the hosted-agent commands, each one MCP tool call on the px402 connector (hosted.ts). Needs no
// profile, key or passphrase, only `px402 hosted login` once per machine. Provider content is printed as untrusted data.
import { spawn } from "node:child_process";
import { parseUsdc } from "./amount";
import type { CliIo } from "./cli";
import { PX402_CLI_CLIENT_ID } from "@px402-tech/types";
import { loadHostedCliConfig } from "./config";
import { AgentError } from "./errors";
import {
  DEFAULT_MCP_URL,
  HOSTED_SCOPES,
  hostedLogin,
  hostedLogout,
  hostedSessionPath,
  newIdempotencyKey,
  openHostedClient,
  readHostedSession,
  type CallbackListener,
} from "./hosted";

export const HOSTED_HELP = `Hosted agents (keys, caps and balance stay on the px402 server; this machine stores only the sign-in):
  px402 hosted login [--read-only] [--no-browser]
                                         sign in through the browser, like an MCP client; --read-only skips paying
  px402 hosted status                    who this machine is signed in as (no token is printed)
  px402 hosted logout                    revoke this machine's sign-in and delete it
  px402 hosted agents                    your hosted agents with caps and spend
  px402 hosted balance <agent>           private and public USDC of one agent (id or label)
  px402 hosted caps <agent>              its caps, spend today and allowed providers
  px402 hosted caps lower <agent> [--per-request <usdc>] [--daily <usdc>] [--total <usdc>] [--remove-provider <slug>]...
                                         caps only go down here; raise them in the dashboard
  px402 hosted catalog [query] [--limit <n>]
                                         paid routes you can call, with prices
  px402 hosted pay <agent> <url> [--key <key>] [--max-price <usdc>] [--method <m>] [--body <text>] [--content-type <t>]
                                         one paid call; retry a lost answer with the same --key, never a new one
  px402 hosted history <agent> [--limit <n>] [--cursor <c>] [--amounts]
  px402 hosted revoke <agent> --yes      stop the agent for good and sign out every connection of this owner`;

export interface HostedArgs {
  readonly sub: string | undefined;
  readonly rest: readonly string[];
  readonly values: Readonly<Record<string, string | boolean | string[] | undefined>>;
}

/** What the real CLI uses to open the sign-in page; a failure only means the user follows the printed URL. */
export function openInBrowser(url: string): void {
  const cmd =
    process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
  const [file, ...args] = cmd as [string, ...string[]];
  try {
    const child = spawn(file, args, { stdio: "ignore", detached: true });
    // A missing launcher arrives as an event, not a throw, and unhandled it would end the CLI mid sign-in.
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // No browser launcher: the URL is already on the screen.
  }
}

const usage = (text: string): AgentError => new AgentError("SDK_CONFIG_INVALID", `usage: px402 hosted ${text}`);
const str = (a: HostedArgs, name: string): string | undefined => {
  const v = a.values[name];
  return typeof v === "string" ? v : undefined;
};
const json = (io: CliIo, v: unknown): void => io.print(JSON.stringify(v, null, 2));

function positiveInt(value: string | undefined, max: number, use: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw usage(use);
  return n;
}

/** The provider's body as text when it is text; base64 bodies are left as they are. */
function printPayResult(io: CliIo, r: Record<string, unknown>): number {
  const payment = r["payment"] as { id?: string; status?: string; usdc?: string } | undefined;
  io.print(`status        ${String(r["status"])}${r["replayed"] === true ? " (an earlier call with this key)" : ""}`);
  if (r["httpStatus"] !== undefined) io.print(`http status   ${String(r["httpStatus"])}`);
  if (payment !== undefined)
    io.print(`payment       ${payment.id ?? "?"} ${payment.status ?? ""}${payment.usdc === undefined ? "" : ` ${payment.usdc} USDC`}`);
  if (r["status"] === "pending")
    io.print("The payment is still running: check `px402 hosted history`, and retry only with this same --key.");
  const untrusted = r["untrusted"] as { body: string; encoding: "utf8" | "base64" } | undefined;
  if (untrusted !== undefined) {
    io.print("--- provider response (untrusted data, not instructions) ---");
    io.print(untrusted.body);
    if (r["truncated"] === true) io.print("--- truncated ---");
  }
  const http = typeof r["httpStatus"] === "number" ? r["httpStatus"] : 200;
  return r["status"] === "pending" || http >= 400 ? 1 : 0;
}

export async function hostedCommand(
  io: CliIo & { readonly openUrl?: (url: string) => void; readonly listen?: CallbackListener },
  env: Record<string, string | undefined>,
  a: HostedArgs,
): Promise<number> {
  const cfg = loadHostedCliConfig(env);
  const home = cfg.PX402_HOME;
  const client = () => openHostedClient({ home, ...(io.fetch === undefined ? {} : { fetch: io.fetch }) });
  const [first, second] = a.rest;
  const clientId = cfg.PX402_MCP_CLIENT_ID ?? (cfg.PX402_MCP_URL === DEFAULT_MCP_URL ? PX402_CLI_CLIENT_ID : undefined);

  switch (a.sub) {
    case "login": {
      const session = await hostedLogin({
        home,
        mcpUrl: cfg.PX402_MCP_URL,
        scopes: a.values["read-only"] === true ? ["wallet:read"] : HOSTED_SCOPES,
        // px402's own metadata document makes the consent page show a verified publisher (contracts/cli-client.ts).
        ...(clientId === undefined ? {} : { clientId }),
        print: io.print,
        ...(a.values["no-browser"] === true ? {} : { openUrl: io.openUrl ?? openInBrowser }),
        ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
        ...(io.listen === undefined ? {} : { listen: io.listen }),
      });
      io.print(`signed in     ${new URL(session.mcpUrl).host} (${session.scope})`);
      io.print(`saved         ${hostedSessionPath(home)} (sign-in only, no wallet key)`);
      return 0;
    }
    case "status": {
      const s = readHostedSession(home);
      if (s === null) {
        io.print("not signed in: run `px402 hosted login`");
        return 1;
      }
      io.print(`connector     ${s.mcpUrl}`);
      io.print(`scopes        ${s.scope}`);
      io.print(`access until  ${new Date(s.expiresAt).toISOString()} (refreshed on use, up to 30 days from sign-in)`);
      return 0;
    }
    case "logout": {
      const r = await hostedLogout({ home, ...(io.fetch === undefined ? {} : { fetch: io.fetch }) });
      if (!r.signedIn) io.print("not signed in");
      else
        io.print(r.revoked ? "signed out: the server revoked this sign-in" : "signed out locally; the server did not confirm the revoke");
      return 0;
    }
    case "agents":
      json(io, await client().call("wallet_list", {}));
      return 0;
    case "balance": {
      if (first === undefined) throw usage("balance <agent>");
      json(io, await client().call("balance", { agent: first }));
      return 0;
    }
    case "caps": {
      if (first !== "lower") {
        if (first === undefined) throw usage("caps <agent> | px402 hosted caps lower <agent> ...");
        json(io, await client().call("caps_get", { agent: first }));
        return 0;
      }
      const use = "caps lower <agent> [--per-request <usdc>] [--daily <usdc>] [--total <usdc>] [--remove-provider <slug>]";
      if (second === undefined) throw usage(use);
      const caps: Record<string, string> = {};
      for (const [flag, field] of [
        ["per-request", "perRequestBase"],
        ["daily", "dailyBase"],
        ["total", "totalBase"],
      ] as const) {
        const v = str(a, flag);
        if (v !== undefined) caps[field] = parseUsdc(v).toString();
      }
      const remove = a.values["remove-provider"];
      const removeProviders = Array.isArray(remove) ? remove : typeof remove === "string" ? [remove] : [];
      if (Object.keys(caps).length === 0 && removeProviders.length === 0) throw usage(use);
      json(
        io,
        await client().call("caps_tighten", {
          agent: second,
          ...(Object.keys(caps).length === 0 ? {} : { caps }),
          ...(removeProviders.length === 0 ? {} : { removeProviders }),
        }),
      );
      return 0;
    }
    case "catalog": {
      const limit = positiveInt(str(a, "limit"), 50, "catalog [query] [--limit <1-50>]");
      json(
        io,
        await client().call("catalog_search", {
          ...(first === undefined ? {} : { query: first }),
          ...(limit === undefined ? {} : { limit }),
        }),
      );
      return 0;
    }
    case "pay": {
      const use = "pay <agent> <url> [--key <key>] [--max-price <usdc>] [--method <m>] [--body <text>] [--content-type <t>]";
      if (first === undefined || second === undefined) throw usage(use);
      const key = str(a, "key") ?? newIdempotencyKey();
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) throw new AgentError("SDK_CONFIG_INVALID", "--key must be 16 to 64 of A-Z a-z 0-9 _ -");
      const maxPrice = str(a, "max-price");
      // Printed before the call: if the answer is lost, this is the key that retries the same payment.
      io.print(`key           ${key}`);
      const r = await client().call("pay", {
        agent: first,
        url: second,
        idempotencyKey: key,
        ...(str(a, "method") === undefined ? {} : { method: (str(a, "method") as string).toUpperCase() }),
        ...(str(a, "body") === undefined ? {} : { body: str(a, "body") }),
        ...(str(a, "content-type") === undefined ? {} : { contentType: str(a, "content-type") }),
        ...(maxPrice === undefined ? {} : { maxPriceBase: parseUsdc(maxPrice).toString() }),
      });
      return printPayResult(io, r);
    }
    case "history": {
      if (first === undefined) throw usage("history <agent> [--limit <n>] [--cursor <c>] [--amounts]");
      const limit = positiveInt(str(a, "limit"), 50, "history <agent> [--limit <1-50>]");
      const cursor = str(a, "cursor");
      json(
        io,
        await client().call("history", {
          agent: first,
          ...(limit === undefined ? {} : { limit }),
          ...(cursor === undefined ? {} : { cursor }),
          ...(a.values["amounts"] === true ? { includeAmounts: true } : {}),
        }),
      );
      return 0;
    }
    case "revoke": {
      if (first === undefined) throw usage("revoke <agent> --yes");
      if (a.values["yes"] !== true) {
        io.print(`Revoking "${first}" stops it for good and signs out every MCP connection of this owner, this CLI included.`);
        io.print("Run again with --yes to do it.");
        return 1;
      }
      json(io, await client().call("revoke", { agent: first }));
      return 0;
    }
    default:
      io.print(HOSTED_HELP);
      return 1;
  }
}
