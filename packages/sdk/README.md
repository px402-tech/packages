# @px402-tech/sdk

The agent side of px402: a wallet whose payments are Helius Privacy Rings private transfers, and an x402 `fetch` that
pays for a call, proves the payment to the provider, and retries the claim until it is served.

```bash
npm install @px402-tech/sdk
```

Or `pnpm add`, `yarn add` or `bun add`.

## Main exports

| Export | What it does |
|---|---|
| `loadAgentSdkConfig(env?)` | Reads and checks the `PX402_*` variables below |
| `openAgentWallet({ config, passphrase })` | Opens the profile's keys (encrypted at rest under the passphrase) and the Rings client |
| `createPaidFetch({ wallet, journal, caps, network, maxPriceBase, ... })` | A `fetch` that pays any 402 within your caps and price ceiling |
| `openJournal({ path, caps })` | The local SQLite record of every payment, so a crash never pays twice |
| `resolveCaps`, `readStoredCaps`, `evaluateCaps` | Per-request, daily, total and per-origin spending caps |
| `withdrawAll` | Move the private balance back out |
| `createPlatformClient` | Signed calls to the provider platform (orgs, domains, providers, routes) |
| `hostedLogin`, `openHostedClient`, `hostedLogout` | Hosted mode: browser sign-in to the MCP connector, then one tool call per method; no local key |
| `runCli(argv)` | The `px402` command, used by `@px402-tech/cli` |

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `PX402_NETWORK` | yes | `devnet` (mainnet is not open) |
| `PX402_HELIUS_RPC_URL` | yes | Your own Helius RPC URL; it embeds your key, so it is never logged |
| `PX402_MAX_PRICE_BASE` | for paying | Refuse any 402 above this price, in base units |
| `PX402_ALLOWED_ORIGINS` | for paying | Comma-separated origins (one-label wildcards allowed) the agent may pay; unset refuses every payment |
| `PX402_PASSPHRASE` | no | 12 or more characters; prompted when unset |
| `PX402_HOME`, `PX402_PROFILE` | no | Where profiles live (`~/.px402`, `default`) |
| `PX402_CAP_PER_REQUEST_BASE`, `PX402_CAP_DAILY_BASE`, `PX402_CAP_TOTAL_BASE` | no | Override the stored caps |
| `PX402_MAX_IN_FLIGHT_PAYMENTS` | no | Transfers built at once, 1 to 64 (default 4) |
| `PX402_PLATFORM_URL` | no | Platform host for provider commands |
| `PX402_MCP_URL` | no | The MCP connector `px402 hosted` signs in to (default `https://devnet.mcp.px402.tech/mcp`) |
| `PX402_MCP_CLIENT_ID` | no | Its OAuth client id, a metadata document URL; the devnet default is px402's own |

The SDK sends no telemetry. Requires Node 22.13 or later, or Bun 1.4.4 or later. The journal uses the runtime's built-in
SQLite (`node:sqlite` or `bun:sqlite`); Node may print one warning that it is experimental.

License: Apache-2.0.
