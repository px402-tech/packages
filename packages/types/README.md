# @px402-tech/types

Wire types and zod schemas of the public px402 API, the same ones the px402 server validates against.

```bash
bun add @px402-tech/types
```

What is in it:

| Area | Exports (examples) |
|---|---|
| x402 | `PRIVATE_TRANSFER_SCHEME`, `SOLANA_DEVNET`, `PaymentSignatureSchema`, `PrivateTransferRequirements` |
| Claims | `CLAIM_DOMAIN`, `claimMessageText` |
| Errors | `ErrorCode`, `PAID_REJECTION_CODES`, `SdkErrorCode` |
| Platform | org, domain, provider and route request and response schemas, `routeContractSchema`, `ROUTE_PRICE_BOUNDS` |
| Owner views | `EarningsResponseSchema`, `TransactionsResponseSchema`, `TimelineResponseSchema` |
| Turnkey | `generateTurnkeyApiKey`, `stampTurnkeyRequest`, `turnkeyCall` (WebCrypto only, no Turnkey SDK) |
| Encoding | `encodeBase58`, `decodeBase58`, `fingerprintOfBytes` |

Amounts are base-unit decimal strings on the wire and `bigint` in process. Requires Bun 1.4.4 or later.

License: Apache-2.0.
