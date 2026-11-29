// file: packages/sdk/src/cli.ts
// The `px402` command line. Wallet commands: init, address, balance, deposit <usdc>, split <n>, owner init, owner
// export-seed. The platform commands (identity, me, provider, admin), which call /platform with a Mint JWT per request.
// `hosted` (hosted-cli.ts) drives hosted agents through the MCP connector, with no local key at all.
// Output goes through `io.print` (stdout); prompts and errors go to stderr. Secrets are never printed, except the proxy
// secret from `provider secret rotate`, which the server shows exactly once.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { formatUsdc, parseUsdc } from "./amount";
import { loadAgentSdkConfig, loadLocationConfig, loadPlatformCliConfig, loadWalletConfig, type LocationConfig } from "./config";
import { readStoredCaps, resolveCaps, writeStoredCaps } from "./caps";
import { openJournal } from "./journal";
import { createPaidFetch } from "./paid-fetch";
import { profileDir } from "./store";
import { join } from "node:path";
import { decodePaymentResponseHeader } from "@x402/fetch";
import { AgentError } from "./errors";
import { exportSeed, exportTurnkeySeed, importKeyFingerprint, ownerInit, turnkeySolanaAccount } from "./owner";
import { createProfileKey, profileAddresses } from "./profile";
import {
  AdminActionResponseSchema,
  AdminQueueResponseSchema,
  DomainChallengeResponseSchema,
  DomainCheckResponseSchema,
  EarningsResponseSchema,
  MeResponseSchema,
  OrgDetailResponseSchema,
  OrgSchema,
  ProviderSchema,
  ROUTE_PRICE_BOUNDS,
  ReceiverPrepareResponseSchema,
  ReceiverResponseSchema,
  RotateSecretResponseSchema,
  RouteImportResponseSchema,
  SubmitResponseSchema,
  TransactionsResponseSchema,
  routeContractSchema,
} from "@px402-tech/types";
import { z } from "zod";
import { createPlatformClient, type PlatformClient } from "./platform-client";
import { importTurnkeyIdentity, openTurnkeyIdentity, readTurnkeyIdentityInfo, type TurnkeyIdentity } from "./turnkey-identity";
import { promptLine, promptSecret } from "./prompt";
import { keyFilePath } from "./store";
import { openAgentWallet } from "./wallet";
import type { CallbackListener } from "./hosted";
import { HOSTED_HELP, hostedCommand, openInBrowser } from "./hosted-cli";

export interface CliIo {
  readonly env: Record<string, string | undefined>;
  print(line: string): void;
  secret(question: string): Promise<string>;
  line(question: string): Promise<string>;
  /** Test seam for the platform and Turnkey calls; the real CLI uses the global fetch. */
  readonly fetch?: typeof fetch;
  /** Hosted sign-in seams: how the browser opens and how the 127.0.0.1 callback is served. */
  readonly openUrl?: (url: string) => void;
  readonly listen?: CallbackListener;
}

export const processIo: CliIo = {
  env: process.env,
  print: (line) => void process.stdout.write(`${line}\n`),
  secret: promptSecret,
  line: promptLine,
  openUrl: openInBrowser,
};

const HELP = `px402: private x402 agent wallet

  px402 init [--profile <name>]          create a profile and print its addresses
  px402 address                          print the Solana and shielded addresses
  px402 balance                          sync and show private and public USDC
  px402 deposit <usdc>                   move public USDC into the private balance (visible on chain)
  px402 split <n>                        split the private balance into n outputs for concurrency
  px402 pay <url>                        pay for a GET with a private transfer and print the response
  px402 caps set --per-request <usdc> --daily <usdc> --total <usdc>
                                         store the spending caps (env PX402_CAP_* overrides them)
  px402 owner init                       create the receiver key on this machine
  px402 owner export-seed --to <key> [--out <file>] [--yes]
                                         encrypt the receiver seed to the server's one-time import key

Provider platform (each call is signed by your Turnkey sub-org's root API key, one Mint JWT per request):
  px402 identity init --sub-org <uuid> --user <uuid> --import
                                         store an existing Turnkey root API key (prompts for both halves)
  px402 identity show                    print the sub-org, user and public key
  px402 me                               register or refresh your platform user and list your orgs
  px402 provider org create --slug <slug> --name <name>
  px402 provider org show --org <orgId>
  px402 provider domain add <hostname> --org <orgId>
                                         print the TXT record that proves you control the hostname
  px402 provider domain check <domainId> check the TXT record now
  px402 provider create --org <orgId> --slug <slug> --name <name> [--description <text>] --domain <domainId>
                        --upstream <url>
  px402 provider upstream set --provider <id> --upstream <url> [--domain <domainId>]
                                         a new host or domain sends an approved provider back to review
  px402 provider secret rotate --provider <id>
                                         print the new proxy secret (shown once)
  px402 provider receiver import --provider <id> [--yes]
                                         import the receiver seed of your Turnkey Solana wallet
  px402 provider routes import <file.json> --provider <id>
  px402 provider routes submit --provider <id>
  px402 provider earnings --provider <id> [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>]
  px402 provider refunds --provider <id> paid calls that lapsed unserved
  px402 admin queue
  px402 admin approve <org|route-version> <id>
  px402 admin approve provider <id> --domain <domainId> --upstream <url>
                                         the domain and upstream you reviewed in the queue; refused if
                                         the owner changed them since
  px402 admin reject <org|provider|route-version> <id> --reason <text>
  px402 admin suspend <org|provider|route> <id> --reason <text>
  px402 admin unsuspend <org|provider|route> <id>
                                         admin commands always prompt for the passphrase and refuse
                                         to run while PX402_PASSPHRASE is set

${HOSTED_HELP}

Environment: PX402_HOME, PX402_PROFILE, PX402_PASSPHRASE (12+ chars; prompted when unset),
PX402_NETWORK, PX402_HELIUS_RPC_URL (balance, deposit, split, pay), PX402_MAX_PRICE_BASE (pay),
PX402_ALLOWED_ORIGINS (pay, required: comma list of origins; pay refuses when it is unset),
PX402_PLATFORM_URL (default https://devnet.platform.px402.tech), PX402_TURNKEY_API_URL (default https://api.turnkey.com),
PX402_MCP_URL (hosted; default https://devnet.mcp.px402.tech/mcp).`;

async function newPassphrase(io: CliIo, cfg: LocationConfig): Promise<string> {
  if (cfg.PX402_PASSPHRASE !== undefined) return cfg.PX402_PASSPHRASE;
  const first = await io.secret("New passphrase (12+ characters): ");
  if (first.length < 12) throw new AgentError("SDK_CONFIG_INVALID", "passphrase must be at least 12 characters");
  if ((await io.secret("Repeat passphrase: ")) !== first) throw new AgentError("SDK_CONFIG_INVALID", "passphrases do not match");
  return first;
}

const existingPassphrase = async (io: CliIo, cfg: LocationConfig): Promise<string> => cfg.PX402_PASSPHRASE ?? io.secret("Passphrase: ");

const usage = (text: string): AgentError => new AgentError("SDK_CONFIG_INVALID", `usage: ${text}`);

/** One path segment as the server's canonical path check accepts it; anything else would only come back as a 401. */
function seg(value: string | undefined, use: string): string {
  if (value === undefined || !/^[A-Za-z0-9._~-]+$/.test(value) || value === "." || value === "..") throw usage(use);
  return value;
}

/** JSON for the screen; base unit amounts are bigints after parsing. */
const printJson = (io: CliIo, v: unknown): void =>
  io.print(JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x), 2));

interface Platform {
  readonly client: PlatformClient;
  readonly identity: TurnkeyIdentity;
  readonly turnkeyUrl: string;
}

/**
 * Admin actions take the passphrase only as typed. The profile has one key file under one passphrase for every
 * command, so prompting alone would protect nothing once PX402_PASSPHRASE is exported for `px402 me` or `provider`:
 * whatever reads that environment could open the key and call the admin API itself. Admin commands therefore refuse to
 * run while it is set, so an admin's passphrase is never left in the environment of the shell they use as admin.
 */
async function openPlatform(io: CliIo, env: Record<string, string | undefined>, admin: boolean): Promise<Platform> {
  const cfg = loadPlatformCliConfig(env);
  if (admin && cfg.PX402_PASSPHRASE !== undefined)
    throw new AgentError(
      "SDK_CONFIG_INVALID",
      "admin commands refuse to run while PX402_PASSPHRASE is set: unset it, and never set it for an admin profile",
    );
  const passphrase = cfg.PX402_PASSPHRASE ?? (await io.secret("Passphrase: "));
  const identity = await openTurnkeyIdentity({ home: cfg.PX402_HOME, profile: cfg.PX402_PROFILE, passphrase });
  const client = createPlatformClient({
    baseUrl: cfg.PX402_PLATFORM_URL,
    turnkeyUrl: cfg.PX402_TURNKEY_API_URL,
    identity,
    ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
  });
  return { client, identity, turnkeyUrl: cfg.PX402_TURNKEY_API_URL };
}

const ADMIN_SUBJECTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  approve: { org: "orgs", provider: "providers", "route-version": "route-versions" },
  reject: { org: "orgs", provider: "providers", "route-version": "route-versions" },
  suspend: { org: "orgs", provider: "providers", route: "routes" },
  unsuspend: { org: "orgs", provider: "providers", route: "routes" },
};

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

interface PlatformArgs {
  readonly sub: string | undefined;
  readonly rest: readonly string[];
  readonly values: Readonly<Record<string, string | boolean | string[] | undefined>>;
}

const str = (a: PlatformArgs, name: string): string | undefined => {
  const v = a.values[name];
  return typeof v === "string" ? v : undefined;
};

async function identityCommand(io: CliIo, env: Record<string, string | undefined>, a: PlatformArgs): Promise<number> {
  const cfg = loadLocationConfig(env);
  const where = { home: cfg.PX402_HOME, profile: cfg.PX402_PROFILE };
  if (a.sub === "show") {
    const info = readTurnkeyIdentityInfo(where);
    io.print(`sub-org       ${info.subOrgId}`);
    io.print(`user          ${info.userId}`);
    io.print(`public key    ${info.publicKey}`);
    return 0;
  }
  const use = "px402 identity init --sub-org <uuid> --user <uuid> --import";
  if (a.sub !== "init") throw usage(`${use} | px402 identity show`);
  const subOrgId = str(a, "sub-org");
  const userId = str(a, "user");
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (subOrgId === undefined || userId === undefined || !uuid.test(subOrgId) || !uuid.test(userId)) throw usage(use);
  // Registering a new key on a sub-org root needs a credential the CLI does not hold; only an existing key is imported.
  if (a.values["import"] !== true)
    throw new AgentError("SDK_CONFIG_INVALID", `only importing an existing Turnkey API key is supported: ${use}`);
  const publicKeyHex = (await io.line("Turnkey API public key (hex): ")).trim();
  const privateKeyHex = (await io.secret("Turnkey API private key (hex): ")).trim();
  const created = await importTurnkeyIdentity({
    ...where,
    subOrgId,
    userId,
    publicKeyHex,
    privateKeyHex,
    passphrase: await newPassphrase(io, cfg),
  });
  io.print(`key file      ${created.path}`);
  io.print(`sub-org       ${created.subOrgId}`);
  io.print(`user          ${created.userId}`);
  io.print(`public key    ${created.publicKey}`);
  io.print("Next: `px402 me` registers this identity with the platform.");
  return 0;
}

async function providerCommand(io: CliIo, env: Record<string, string | undefined>, a: PlatformArgs): Promise<number> {
  const [action, ...args] = a.rest;
  const provider = (use: string): string => seg(str(a, "provider"), use);
  switch (a.sub) {
    case "org": {
      if (action === "create") {
        const use = "px402 provider org create --slug <slug> --name <name>";
        const slug = str(a, "slug");
        const name = str(a, "name");
        if (slug === undefined || name === undefined) throw usage(use);
        const { client } = await openPlatform(io, env, false);
        const org = await client.call("POST", "/orgs", { body: { slug, name } }, OrgSchema);
        io.print(`org           ${org.id}`);
        io.print(`slug          ${org.slug}`);
        io.print(`status        ${org.status}`);
        io.print("An admin reviews new orgs; providers go live only in an approved org.");
        return 0;
      }
      if (action === "show") {
        const orgId = seg(str(a, "org"), "px402 provider org show --org <orgId>");
        const { client } = await openPlatform(io, env, false);
        printJson(io, await client.call("GET", `/orgs/${orgId}`, {}, OrgDetailResponseSchema));
        return 0;
      }
      throw usage("px402 provider org create --slug <slug> --name <name> | px402 provider org show --org <orgId>");
    }
    case "domain": {
      if (action === "add") {
        const use = "px402 provider domain add <hostname> --org <orgId>";
        const hostname = args[0];
        if (hostname === undefined || args.length !== 1) throw usage(use);
        const orgId = seg(str(a, "org"), use);
        const { client } = await openPlatform(io, env, false);
        const r = await client.call("POST", "/domains", { body: { orgId, hostname } }, DomainChallengeResponseSchema);
        io.print(`domain        ${r.domain.id}`);
        io.print(`status        ${r.domain.status}`);
        io.print(`TXT name      ${r.txtName}`);
        io.print(`TXT value     ${r.txtValue}`);
        io.print(`expires       ${r.domain.tokenExpiresAt}`);
        io.print(`Publish the TXT record and wait until it resolves, then run \`px402 provider domain check ${r.domain.id}\`.`);
        // A check before the record exists makes the resolvers px402 asks cache "no record" for the zone's
        // negative TTL, so a check right after publishing can keep failing for that long.
        io.print("Do not check before publishing: resolvers can then cache the missing record for up to the zone's");
        io.print("negative TTL (the SOA minimum, often 30 minutes), and the check keeps failing until it expires.");
        return 0;
      }
      if (action === "check") {
        const domainId = seg(args[0], "px402 provider domain check <domainId>");
        const { client } = await openPlatform(io, env, false);
        const r = await client.call("POST", `/domains/${domainId}/check`, {}, DomainCheckResponseSchema);
        io.print(`domain        ${r.domain.id}`);
        io.print(`hostname      ${r.domain.hostname}`);
        io.print(`status        ${r.domain.status}`);
        return 0;
      }
      throw usage("px402 provider domain add <hostname> --org <orgId> | px402 provider domain check <domainId>");
    }
    case "create": {
      const use =
        "px402 provider create --org <orgId> --slug <slug> --name <name> [--description <text>] --domain <domainId> --upstream <url>";
      const slug = str(a, "slug");
      const name = str(a, "name");
      const upstreamUrl = str(a, "upstream");
      if (slug === undefined || name === undefined || upstreamUrl === undefined) throw usage(use);
      const orgId = seg(str(a, "org"), use);
      const domainId = seg(str(a, "domain"), use);
      const description = str(a, "description");
      const { client } = await openPlatform(io, env, false);
      const body = { orgId, slug, displayName: name, domainId, upstreamUrl, ...(description === undefined ? {} : { description }) };
      const p = await client.call("POST", "/providers", { body }, ProviderSchema);
      io.print(`provider      ${p.id}`);
      io.print(`slug          ${p.slug}`);
      io.print(`status        ${p.status}`);
      return 0;
    }
    case "upstream": {
      const use = "px402 provider upstream set --provider <id> --upstream <url> [--domain <domainId>]";
      const upstreamUrl = str(a, "upstream");
      if (action !== "set" || upstreamUrl === undefined) throw usage(use);
      const id = provider(use);
      const domain = str(a, "domain");
      const domainId = domain === undefined ? undefined : seg(domain, use);
      io.print(
        "Note: a new upstream host or domain sends an approved provider back to admin review; paid calls stop until it is approved again.",
      );
      const { client } = await openPlatform(io, env, false);
      const p = await client.call(
        "PATCH",
        `/providers/${id}`,
        { body: { upstreamUrl, ...(domainId === undefined ? {} : { domainId }) } },
        ProviderSchema,
      );
      io.print(`provider      ${p.id}`);
      io.print(`upstream      ${p.upstreamUrl ?? "(none)"}`);
      io.print(`status        ${p.status}`);
      return 0;
    }
    case "secret": {
      const use = "px402 provider secret rotate --provider <id>";
      if (action !== "rotate") throw usage(use);
      const id = provider(use);
      const { client } = await openPlatform(io, env, false);
      const r = await client.call("POST", `/providers/${id}/secret`, {}, RotateSecretResponseSchema);
      io.print(`header        ${r.header}`);
      io.print(`secret        ${r.secret}`);
      io.print("This is the only time the secret is shown. Configure your upstream to require it on every request.");
      return 0;
    }
    case "receiver": {
      const use = "px402 provider receiver import --provider <id> [--yes]";
      if (action !== "import") throw usage(use);
      const id = provider(use);
      const p = await openPlatform(io, env, false);
      const tk = { identity: p.identity, turnkeyUrl: p.turnkeyUrl, ...(io.fetch === undefined ? {} : { fetch: io.fetch }) };
      const walletAddress = await turnkeySolanaAccount(tk);
      io.print(`receiver wallet  ${walletAddress}`);
      const prep = await p.client.call(
        "POST",
        `/providers/${id}/receiver/prepare`,
        { body: { walletAddress } },
        ReceiverPrepareResponseSchema,
      );
      // The server's words come over the authenticated call; recomputing them from the key it sent catches a response
      // whose fingerprint and key disagree.
      const words = (await importKeyFingerprint(prep.publicKey)).join(" ");
      if (words !== prep.fingerprint.join(" ")) throw new AgentError("SDK_CONFIG_INVALID", "the import key does not match its fingerprint");
      io.print(`import key fingerprint: ${words}`);
      if (a.values["yes"] !== true && (await io.line("Type yes to import this wallet's receiver seed: ")).trim().toLowerCase() !== "yes") {
        io.print("not imported");
        return 1;
      }
      const { file } = await exportTurnkeySeed(tk, { walletAddress, importPublicKey: prep.publicKey });
      const r = await p.client.call(
        "POST",
        `/providers/${id}/receiver`,
        { body: { sessionId: prep.sessionId, exportFile: file } },
        ReceiverResponseSchema,
      );
      io.print(`wallet        ${r.walletAddress}`);
      io.print(`shielded      ${r.shieldedAddress}`);
      io.print("The derivation signature also stays in your Turnkey sub-org's activity log, which the px402 parent org can read.");
      return 0;
    }
    case "routes": {
      if (action === "import") {
        const use = "px402 provider routes import <file.json> --provider <id>";
        const file = args[0];
        if (file === undefined || args.length !== 1) throw usage(use);
        const id = provider(use);
        let contract: unknown;
        try {
          contract = JSON.parse(readFileSync(file, "utf8"));
        } catch (cause) {
          throw new AgentError("SDK_CONFIG_INVALID", `cannot read ${file} as JSON`, { cause });
        }
        // The local check uses the network's static floor; the server applies the effective minimum on import.
        const local = routeContractSchema(ROUTE_PRICE_BOUNDS.devnet).safeParse(contract);
        if (!local.success)
          throw new AgentError("SDK_CONFIG_INVALID", `${file} is not a valid route contract:\n${z.prettifyError(local.error)}`);
        const { client } = await openPlatform(io, env, false);
        const r = await client.call("POST", "/routes/import", { body: { providerId: id, contract } }, RouteImportResponseSchema);
        io.print(`created       ${r.created.join(", ") || "-"}`);
        io.print(`drafted       ${r.drafted.join(", ") || "-"}`);
        io.print(`unchanged     ${r.unchanged.join(", ") || "-"}`);
        io.print(`not in file   ${r.notInFile.join(", ") || "-"}`);
        if (r.created.length + r.drafted.length > 0)
          io.print(`Next: \`px402 provider routes submit --provider ${id}\` sends the drafts to review.`);
        return 0;
      }
      if (action === "submit") {
        const id = provider("px402 provider routes submit --provider <id>");
        const { client } = await openPlatform(io, env, false);
        const r = await client.call("POST", `/providers/${id}/routes/submit`, {}, SubmitResponseSchema);
        for (const x of r.results) io.print(`${x.routeId.padEnd(24)} ${x.outcome}${x.versionId === null ? "" : ` ${x.versionId}`}`);
        if (r.results.length === 0) io.print("no drafts to submit");
        return 0;
      }
      throw usage("px402 provider routes import <file.json> --provider <id> | px402 provider routes submit --provider <id>");
    }
    case "earnings": {
      const id = provider("px402 provider earnings --provider <id> [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>]");
      const to = str(a, "to") ?? isoDay(new Date());
      const from = str(a, "from") ?? isoDay(new Date(Date.parse(`${to}T00:00:00Z`) - 29 * 86_400_000));
      const { client } = await openPlatform(io, env, false);
      printJson(
        io,
        await client.call("GET", `/providers/${id}/earnings`, { query: new URLSearchParams({ from, to }) }, EarningsResponseSchema),
      );
      return 0;
    }
    case "refunds": {
      const id = provider("px402 provider refunds --provider <id>");
      const { client } = await openPlatform(io, env, false);
      printJson(
        io,
        await client.call(
          "GET",
          `/providers/${id}/transactions`,
          { query: new URLSearchParams({ status: "lapsed" }) },
          TransactionsResponseSchema,
        ),
      );
      return 0;
    }
    default:
      throw usage("px402 provider <org|domain|create|upstream|secret|receiver|routes|earnings|refunds> ... (see px402 --help)");
  }
}

async function adminCommand(io: CliIo, env: Record<string, string | undefined>, a: PlatformArgs): Promise<number> {
  if (a.sub === "queue") {
    const { client } = await openPlatform(io, env, true);
    printJson(io, await client.adminCall("GET", "/admin/queue", {}, AdminQueueResponseSchema));
    return 0;
  }
  const subjects = a.sub === undefined ? undefined : ADMIN_SUBJECTS[a.sub];
  const [kind, id] = a.rest;
  const use = "px402 admin <approve|reject|suspend|unsuspend> <kind> <id> [--reason <text>] (see px402 --help)";
  const plural = subjects === undefined || kind === undefined ? undefined : subjects[kind];
  if (plural === undefined || a.rest.length !== 2) throw usage(use);
  const reason = str(a, "reason");
  if ((a.sub === "reject" || a.sub === "suspend") && reason === undefined) throw usage(`px402 admin ${a.sub} ${kind} <id> --reason <text>`);
  const target = seg(id, use);
  const body: Record<string, string> = reason === undefined ? {} : { reason };
  if (a.sub === "approve" && kind === "provider") {
    const domainId = str(a, "domain");
    const upstreamUrl = str(a, "upstream");
    if (domainId === undefined || upstreamUrl === undefined)
      throw usage("px402 admin approve provider <id> --domain <domainId> --upstream <url>");
    Object.assign(body, { domainId, upstreamUrl });
  }
  const { client } = await openPlatform(io, env, true);
  const r = await client.adminCall("POST", `/admin/${plural}/${target}/${a.sub}`, { body }, AdminActionResponseSchema);
  io.print(`${r.subjectType} ${r.subjectId} is now ${r.status}`);
  return 0;
}

export async function runCli(argv: readonly string[], io: CliIo = processIo): Promise<number> {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      profile: { type: "string" },
      to: { type: "string" },
      out: { type: "string" },
      yes: { type: "boolean" },
      "sub-org": { type: "string" },
      user: { type: "string" },
      import: { type: "boolean" },
      org: { type: "string" },
      slug: { type: "string" },
      name: { type: "string" },
      description: { type: "string" },
      domain: { type: "string" },
      upstream: { type: "string" },
      provider: { type: "string" },
      reason: { type: "string" },
      from: { type: "string" },
      "per-request": { type: "string" },
      daily: { type: "string" },
      total: { type: "string" },
      help: { type: "boolean", short: "h" },
      // px402 hosted
      key: { type: "string" },
      "max-price": { type: "string" },
      method: { type: "string" },
      body: { type: "string" },
      "content-type": { type: "string" },
      limit: { type: "string" },
      cursor: { type: "string" },
      amounts: { type: "boolean" },
      "read-only": { type: "boolean" },
      "no-browser": { type: "boolean" },
      "remove-provider": { type: "string", multiple: true },
    },
  });
  const env = values.profile === undefined ? io.env : { ...io.env, PX402_PROFILE: values.profile };
  const [command, sub, ...rest] = positionals;
  if (values.help === true || command === undefined) {
    io.print(HELP);
    return command === undefined && values.help !== true ? 1 : 0;
  }

  switch (command) {
    case "init": {
      const cfg = loadLocationConfig(env);
      const created = await createProfileKey({
        home: cfg.PX402_HOME,
        profile: cfg.PX402_PROFILE,
        kind: "agent",
        passphrase: await newPassphrase(io, cfg),
      });
      io.print(`profile       ${cfg.PX402_PROFILE}`);
      io.print(`key file      ${created.path}`);
      io.print(`address       ${created.address}`);
      io.print(`shielded      ${created.shieldedAddress}`);
      io.print("Fund the address with SOL (fees) and USDC, then run `px402 deposit <usdc>`.");
      return 0;
    }
    case "address": {
      const cfg = loadLocationConfig(env);
      const a = await profileAddresses({
        home: cfg.PX402_HOME,
        profile: cfg.PX402_PROFILE,
        kind: "agent",
        passphrase: await existingPassphrase(io, cfg),
      });
      io.print(`address       ${a.address}`);
      io.print(`shielded      ${a.shieldedAddress}`);
      return 0;
    }
    case "balance":
    case "deposit":
    case "split": {
      // Validate the argument before asking for a passphrase or touching the network.
      const arg = command === "balance" ? undefined : sub;
      if (command !== "balance" && arg === undefined)
        throw new AgentError("SDK_INVALID_AMOUNT", `usage: px402 ${command} <${command === "deposit" ? "usdc" : "n"}>`);
      const amount = command === "deposit" ? parseUsdc(arg ?? "") : 0n;
      const parts = command === "split" ? Number(arg) : 0;
      const config = loadWalletConfig(env);
      const wallet = await openAgentWallet({ config, passphrase: await existingPassphrase(io, config) });
      try {
        if (command === "balance") {
          const b = await wallet.balance();
          io.print(`private USDC  ${formatUsdc(b.privateBase)}`);
          io.print(`public USDC   ${formatUsdc(b.publicBase)}`);
          io.print(`synced slot   ${b.syncedSlot}`);
        } else if (command === "deposit") {
          const r = await wallet.deposit(amount);
          io.print(`deposited ${formatUsdc(amount)} USDC (public on chain)`);
          io.print(`signature     ${r.signature}`);
        } else {
          const r = await wallet.split(parts);
          io.print(`split into ${parts}`);
          io.print(`signature     ${r.signature}`);
        }
      } finally {
        wallet.close();
      }
      return 0;
    }
    case "caps": {
      if (sub !== "set" || values["per-request"] === undefined || values.daily === undefined || values.total === undefined) {
        throw new AgentError("SDK_CONFIG_INVALID", "usage: px402 caps set --per-request <usdc> --daily <usdc> --total <usdc>");
      }
      const cfg = loadLocationConfig(env);
      const path = writeStoredCaps(cfg.PX402_HOME, cfg.PX402_PROFILE, {
        perRequestBase: parseUsdc(values["per-request"]),
        dailyBase: parseUsdc(values.daily),
        totalBase: parseUsdc(values.total),
      });
      io.print(`caps saved to ${path}`);
      io.print(`per request ${values["per-request"]}, daily ${values.daily}, total ${values.total} USDC`);
      return 0;
    }
    case "pay": {
      if (sub === undefined) throw new AgentError("SDK_CONFIG_INVALID", "usage: px402 pay <url>");
      const url = new URL(sub);
      const config = loadAgentSdkConfig(env);
      // No caps at all means no payment: resolveCaps throws before the wallet is opened or the network touched.
      const caps = resolveCaps(config, readStoredCaps(config.PX402_HOME, config.PX402_PROFILE));
      const wallet = await openAgentWallet({ config, passphrase: await existingPassphrase(io, config) });
      const journal = openJournal({ path: join(profileDir(config.PX402_HOME, config.PX402_PROFILE), "journal.sqlite"), caps });
      try {
        const paid = createPaidFetch({
          wallet,
          journal,
          caps,
          network: config.PX402_NETWORK,
          maxPriceBase: config.PX402_MAX_PRICE_BASE,
          allowedOrigins: config.PX402_ALLOWED_ORIGINS,
          userAgent: config.PX402_USER_AGENT,
          maxInFlightPayments: config.PX402_MAX_IN_FLIGHT_PAYMENTS,
        });
        const started = performance.now();
        const res = await paid(url);
        const ms = Math.round(performance.now() - started);
        io.print(`status        ${res.status}`);
        io.print(`latency       ${ms} ms`);
        io.print(`trace id      ${res.headers.get("x-request-id") ?? "(none)"}`);
        const receipt = res.headers.get("payment-response");
        if (receipt !== null) {
          const r = decodePaymentResponseHeader(receipt);
          io.print(`PAYMENT-RESPONSE success=${String(r.success)} transaction=${r.transaction} network=${r.network}`);
        }
        io.print(await res.text());
        return res.ok ? 0 : 1;
      } finally {
        journal.close();
        wallet.close();
      }
    }
    case "owner": {
      const cfg = loadLocationConfig(env);
      const where = { home: cfg.PX402_HOME, profile: cfg.PX402_PROFILE };
      if (sub === "init") {
        const created = await ownerInit({ ...where, passphrase: await newPassphrase(io, cfg) });
        io.print(`owner key     ${created.path}`);
        io.print(`address       ${created.address}`);
        io.print(`shielded      ${created.shieldedAddress}`);
        io.print("The spend key stays on this machine. Next: `px402 owner export-seed --to <import-public-key>`.");
        return 0;
      }
      if (sub === "export-seed" && rest.length === 0) {
        if (values.to === undefined) throw new AgentError("SDK_CONFIG_INVALID", "usage: px402 owner export-seed --to <import-public-key>");
        const words = (await importKeyFingerprint(values.to)).join(" ");
        io.print(`import key fingerprint: ${words}`);
        io.print("Compare these four words with the ones the px402 operator shows for this import key.");
        if (values.yes !== true && (await io.line("Type yes if they match: ")).trim().toLowerCase() !== "yes") {
          io.print("not exported");
          return 1;
        }
        const file = await exportSeed({ ...where, passphrase: await existingPassphrase(io, cfg), importPublicKey: values.to });
        const out = resolve(values.out ?? keyFilePath(where.home, where.profile, "owner").replace(/owner-key\.json$/, "seed-export.json"));
        mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
        writeFileSync(out, `${JSON.stringify(file)}\n`, { mode: 0o600 });
        io.print(`encrypted seed written to ${out}`);
        io.print("Give this file to the operator running the import script. It opens only with the one-time import key.");
        return 0;
      }
      throw new AgentError("SDK_CONFIG_INVALID", "usage: px402 owner init | px402 owner export-seed --to <import-public-key>");
    }
    case "identity":
      return identityCommand(io, env, { sub, rest, values });
    case "me": {
      const { client } = await openPlatform(io, env, false);
      const me = await client.call("POST", "/me", {}, MeResponseSchema);
      io.print(`user          ${me.userId}`);
      io.print(`sub-org       ${me.subOrgId}`);
      io.print(`admin         ${me.isAdmin ? "yes" : "no"}`);
      for (const m of me.memberships) io.print(`org           ${m.org.id} ${m.org.slug} (${m.role}, ${m.org.status})`);
      if (me.memberships.length === 0) io.print("No orgs yet: `px402 provider org create --slug <slug> --name <name>`.");
      return 0;
    }
    case "provider":
      return providerCommand(io, env, { sub, rest, values });
    case "admin":
      return adminCommand(io, env, { sub, rest, values });
    case "hosted":
      return hostedCommand(io, env, { sub, rest, values });
    default:
      io.print(`unknown command "${command}"`);
      io.print(HELP);
      return 1;
  }
}
