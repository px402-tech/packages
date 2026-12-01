# Contributing

Thanks for looking. Issues and pull requests are welcome. Open an issue with one of the
[forms](https://github.com/px402-tech/packages/issues/new/choose); a pull request starts from the template.

## How this repository is built

The px402 service is a private monorepo, and these packages live inside it: `packages/types` is the public part of its
contracts package, and `packages/sdk` and `packages/cli` are its agent SDK. A script there writes this repository, so
the private tree stays the one source of truth and the two never drift.

What that means for a pull request:

1. CI here runs the same checks as the private repo: lint, format, typecheck and the tests.
2. A maintainer applies an accepted change to the private tree, and the next export brings it back here. Your commit
   keeps your authorship (`Co-authored-by`), but it may land as part of an export commit rather than as a merge.
3. A change that would need the server to change too (a new field on the wire, a new error code) starts as an issue.

## Rules the code follows

- Develop with Bun: exact dependency versions, `bun.lock` only. The published code must also run on Node 22.13 or later.
- TypeScript `strict`. No `any` without a comment saying why.
- The SDK and CLI send no telemetry, and never log a key, a seed, a passphrase or an RPC URL with an API key in it.
- The SDK never sets `owner` on a transfer: the sender proof needs the agent key as the public signer.

## Running the checks

```bash
bun install
```

```bash
bun run build && bun run lint && bun run format:check && bun run typecheck && bun test
```
