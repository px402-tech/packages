<!--
A security fix does not start here: report the vulnerability privately first (SECURITY.md).
A change that needs the px402 server to change too (a new wire field, error code or endpoint) starts as an issue.
Never include a passphrase, key, seed, token or API key, in the code, the tests, this text or a screenshot.
-->

## What changes

<!-- What this does, in a few sentences. -->

## Why

<!-- The problem it solves. Link the issue: Closes #123 -->

## Packages

- [ ] `@px402-tech/cli`
- [ ] `@px402-tech/sdk`
- [ ] `@px402-tech/types`
- [ ] Docs or repository files only

## Checks

- [ ] `bun run build`
- [ ] `bun run lint`
- [ ] `bun run format:check`
- [ ] `bun run typecheck`
- [ ] `bun test`
- [ ] New or changed behaviour has a test

<!-- If you tried it against devnet, say what you ran and what happened. -->

## Rules the code follows

- [ ] Exact dependency versions, `bun.lock` is the only lockfile, and nothing new that only Bun can run
- [ ] TypeScript `strict`, and no `any` without a comment saying why
- [ ] No telemetry, and nothing logs a key, seed, passphrase or an RPC URL with its API key
- [ ] No transfer sets `owner` (the sender proof needs the agent key as the public signer)
- [ ] A public API change is reflected in that package's README

## How this lands

This repository is published from the private px402 monorepo. A maintainer applies an accepted change there, and the
next export brings it back here, so it may arrive in an export commit instead of a merge of this pull request. Your
authorship is kept with `Co-authored-by`.
