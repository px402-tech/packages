# px402 packages

Open-source client packages for [px402](https://px402.tech): pay-per-request APIs on Solana where each paid call is a
private transfer (Helius Privacy Rings), verified by the API provider's own viewing key. Devnet only for now.

The px402 service itself is closed source. These packages are everything an agent or a provider runs on their own
machine, so anyone can read what touches their keys.

| Package | What it is |
|---|---|
| [`@px402-tech/cli`](packages/cli) | The `px402` command: create an agent profile, fund it, pay for calls, manage caps; provider and admin commands for the platform |
| [`@px402-tech/sdk`](packages/sdk) | The library behind the CLI: `openAgentWallet`, `createPaidFetch` (an x402 `fetch` that pays privately), spending caps, the payment journal, the platform client |
| [`@px402-tech/types`](packages/types) | Wire types and zod schemas of the public px402 API: x402 headers, claims, error codes, platform and owner views, Turnkey request stamping |

`cli` depends on `sdk`, and `sdk` on `types`. Use `types` alone when you only talk to the HTTP API.

## Requirements

[Node](https://nodejs.org) 22.13 or later, or [Bun](https://bun.sh) 1.4.4 or later. Install with npm, pnpm, Yarn or Bun.
The packages are ES modules with TypeScript declarations. Nothing is compiled on install: the payment journal uses the
SQLite built into the runtime (`node:sqlite` or `bun:sqlite`).

Node calls its built-in SQLite experimental. The `px402` command hides that one warning; a program that uses the SDK
on Node may see it once.

## Quick start

Install the command with the package manager you use:

```bash
npm install -g @px402-tech/cli
```

```bash
pnpm add -g @px402-tech/cli
```

```bash
yarn global add @px402-tech/cli
```

```bash
bun add -g @px402-tech/cli
```

`yarn global` is Yarn 1; with Yarn 2 or later, run it without installing: `yarn dlx @px402-tech/cli --help`.

The wallet commands need your own Helius RPC URL, and paying also needs a price ceiling and the origins you allow:

```bash
export PX402_NETWORK=devnet PX402_HELIUS_RPC_URL="https://devnet.helius-rpc.com/?api-key=<your key>"
```

```bash
export PX402_MAX_PRICE_BASE=10000 PX402_ALLOWED_ORIGINS=https://devnet.x402.px402.tech
```

```bash
px402 init
```

```bash
px402 --help
```

The [CLI README](packages/cli/README.md) continues from here: fund the address, deposit, set spending caps and pay.

As a library, add `@px402-tech/sdk` (`npm install`, `pnpm add`, `yarn add` or `bun add`):

```ts
import { join } from "node:path";
import { createPaidFetch, loadAgentSdkConfig, openAgentWallet, openJournal, profileDir, readStoredCaps, resolveCaps } from "@px402-tech/sdk";

const config = loadAgentSdkConfig(); // PX402_* from process.env
const caps = resolveCaps(config, readStoredCaps(config.PX402_HOME, config.PX402_PROFILE));
const wallet = await openAgentWallet({ config, passphrase: process.env.PX402_PASSPHRASE! });
const journal = openJournal({ path: join(profileDir(config.PX402_HOME, config.PX402_PROFILE), "journal.sqlite"), caps });
const paidFetch = createPaidFetch({
  wallet,
  journal,
  caps,
  network: config.PX402_NETWORK,
  maxPriceBase: config.PX402_MAX_PRICE_BASE,
  allowedOrigins: config.PX402_ALLOWED_ORIGINS,
});

const res = await paidFetch("https://devnet.x402.px402.tech/paid/demo");
```

Each package README lists its environment variables and exports.

## How the CLI connects

There is no pairing code. The CLI works in three modes:

| Commands | Identity | Talks to |
|---|---|---|
| `init`, `address`, `balance`, `deposit`, `split`, `pay`, `caps` | A Solana key made by `px402 init` on your machine, encrypted under your passphrase in `~/.px402/<profile>/`. No px402 account; px402 never sees the key | Solana through your own Helius key, and the API you pay over x402 |
| `identity`, `me`, `provider`, `admin` | Your Turnkey sub-org's root API key, imported once with `px402 identity init --import` and stored encrypted. Each call is signed on your machine with a one-use Turnkey token; there are no passwords and no px402 API keys | The px402 platform API |
| `hosted login`, `hosted agents`, `hosted balance`, `hosted pay`, ... | None on this machine. `px402 hosted login` opens the px402 sign-in and consent page in your browser, the same one Claude and Cursor use; the CLI keeps only that revocable sign-in in `~/.px402/hosted.json` (0600), never a wallet key or passphrase | The px402 MCP connector (`devnet.mcp.px402.tech/mcp`), one tool per command. Your hosted agents' keys, caps and balances stay on the server |

The CLI can import an existing Turnkey key but cannot create one yet. In hosted mode the CLI can do what the connector
allows and no more: it pays within your caps and can lower them, but raising caps, adding providers and withdrawing
stay in the px402 dashboard.

To pay, the CLI needs `PX402_NETWORK`, `PX402_HELIUS_RPC_URL`, `PX402_MAX_PRICE_BASE` and `PX402_ALLOWED_ORIGINS`. With
no allowed origin set it refuses every payment (`SDK_ORIGIN_NOT_ALLOWED`).

## Verified on devnet

Checked on 2026-11-25 (UTC) with this repository's `px402` command, run by Bun from source, and an agent profile funded
beforehand. The npm builds are tested on Node and Bun without funds ([`scripts/smoke.mjs`](scripts/smoke.mjs)); no paid
devnet call has been made on Node yet.

| Call | Result | Transaction |
|---|---|---|
| `px402 pay https://devnet.x402.px402.tech/paid/demo` (built-in demo, 0.01 USDC) | 200 in 11.3 s, `PAYMENT-RESPONSE success=true`, private balance 0.15 to 0.14 | [`3ZNXyMW1...MpFPsy`](https://explorer.solana.com/tx/3ZNXyMW114Z4r4iWPsZyXrPmXY2TZ49tLKpgYAV1LmjYCD3NB3qcXoAHCHAvH4qGiKSEtCTHr1YwGyydG2MpFPsy?cluster=devnet) |
| `px402 pay https://acme.devnet.x402.px402.tech/weather/paris` (a provider's own upstream, through the gateway, 0.01 USDC) | 200 in 9.8 s, the upstream's JSON body, private balance 0.14 to 0.13 | [`4Y6iiaZB...5WPt3wE`](https://explorer.solana.com/tx/4Y6iiaZBVWHESUqnGi9X4bGnBKsoYHnTkgJ66gFFfpVFx4BMPYbzvHwFveJQMJ2zUnPQCzRThpbi2GVis5WPt3wE?cluster=devnet) |

What the chain shows for both: finalized, one signer (the agent's address), one program (Privacy Rings,
`ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW`), and no token amounts. The server's own record of the demo call
shows the payment bound to its nonce by sender proof and verified in 2117 ms at slot 526267643, the same slot as the
chain, before the response was served. Only the provider's viewing key could then decrypt it: 0.01 devnet USDC from the
agent's address. That decryption happens when the owner asks and is not stored.

## Privacy

What px402 can and cannot see is stated in the privacy statement on [px402.tech](https://px402.tech). The SDK and CLI
send no telemetry. Funding an agent from a public wallet is visible on chain.

## Development

Development uses Bun; the packages it builds run on Node and Bun.

```bash
bun install
```

```bash
bun run build && bun run lint && bun run format:check && bun run typecheck && bun test
```

To check the packed packages the way a user installs them (`npm`, `pnpm`, `yarn` or `bun`):

```bash
bun run test:install npm
```

This repository is published from the private px402 monorepo, which stays the source of truth. See
[CONTRIBUTING.md](CONTRIBUTING.md) for how a pull request here lands.

## License

[Apache-2.0](LICENSE)
