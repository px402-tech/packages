// file: packages/types/src/cli-client.ts
// The px402 CLI's OAuth client on the MCP connector, as a Client ID Metadata Document: the client id is the https URL of
// this document, which the px402 web app serves, so the consent page names the px402 domain as the publisher instead of showing
// a self-registered, unverified name. Loopback redirect URIs match on any port (RFC 8252 7.3), so one document covers
// every `px402 hosted login`, whatever free port it listens on.
export const PX402_CLI_CLIENT_ID = "https://devnet.app.px402.tech/oauth/px402-cli.json";

export const PX402_CLI_CLIENT_METADATA = {
  client_id: PX402_CLI_CLIENT_ID,
  client_name: "px402 CLI",
  client_uri: "https://devnet.app.px402.tech",
  redirect_uris: ["http://127.0.0.1/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
} as const;
