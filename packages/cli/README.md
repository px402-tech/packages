# @px402-tech/cli

The `px402` command for agents and API providers on px402.

```bash
npm install -g @px402-tech/cli
```

Or `pnpm add -g`, `yarn global add` (Yarn 1) or `bun add -g`. To run it once without installing:
`npx @px402-tech/cli --help` (also `pnpm dlx`, `yarn dlx`, `bunx`).

Agent (keys stay on your machine; there is no px402 login):

```bash
export PX402_NETWORK=devnet PX402_HELIUS_RPC_URL="https://devnet.helius-rpc.com/?api-key=<your key>"
```

```bash
export PX402_MAX_PRICE_BASE=10000 PX402_ALLOWED_ORIGINS=https://devnet.x402.px402.tech
```

```bash
px402 init
```

Before `deposit`, send the address `init` prints some devnet SOL for network fees (https://faucet.solana.com) and
devnet USDC (https://faucet.circle.com).

```bash
px402 deposit 5
```

Set your spending caps, in USDC. With no caps, `pay` refuses to pay.

```bash
px402 caps set --per-request 0.01 --daily 1 --total 5
```

```bash
px402 pay https://devnet.x402.px402.tech/paid/demo
```

Hosted agent (no key on this machine: sign in through the browser, the server signs):

```bash
px402 hosted login
```

```bash
px402 hosted pay <agent> https://devnet.x402.px402.tech/paid/demo
```

`px402 hosted agents`, `balance`, `caps`, `caps lower`, `catalog`, `history`, `revoke` and `logout` work the same way.
A lost answer to `hosted pay` is retried with the `--key` it printed first, never a new one, so it cannot pay twice.

Provider (signed with your Turnkey sub-org's root API key, imported once): `px402 identity init --import`, `px402 provider org create`, `px402 provider domain add`, `px402 provider create`,
`px402 provider routes import`. Run `px402 --help` for every command and the environment it reads; the variables are
listed in the `@px402-tech/sdk` README.

Funding with `deposit` is visible on chain; payments after it are private transfers. The CLI sends no telemetry.
Requires Node 22.13 or later, or Bun 1.4.4 or later.

License: Apache-2.0.
