// Run inside a project that installed the built packages, with Node or Bun. It exercises what differs between the two
// runtimes (the SQLite journal, the sign-in callback server, key files and the Rings hasher), with no network beyond
// loopback and no funds.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaidFetch, createProfileKey, hostedLogin, openJournal, parseUsdc, profileAddresses, USDC_MINT } from "@px402-tech/sdk";
import { claimMessageText, encodeBase58 } from "@px402-tech/types";
import { generateTurnkeyApiKey } from "@px402-tech/types/turnkey";

const runtime = process.versions.bun === undefined ? `node ${process.versions.node}` : `bun ${process.versions.bun}`;
const home = mkdtempSync(join(tmpdir(), "px402-smoke-"));
try {
  assert.equal(parseUsdc("1.25"), 1250000n);
  assert.equal(typeof claimMessageText, "function");
  assert.equal(typeof generateTurnkeyApiKey, "function");

  // The journal: caps and the nonce are enforced in SQLite, and amounts stay bigint across a reopen.
  const path = join(home, "journal.sqlite");
  const caps = { perRequestBase: 20000n, dailyBase: 30000n, totalBase: 30000n };
  let journal = openJournal({ path, caps });
  const payment = { origin: "https://api.example", routeId: "demo--demo", amountBase: 20000n, traceId: "t" };
  assert.equal(await journal.reserve({ ...payment, nonce: "a" }), "reserved");
  assert.equal(await journal.reserve({ ...payment, nonce: "a" }), "duplicate");
  assert.equal(await journal.reserve({ ...payment, nonce: "b" }), "cap_exceeded");
  await journal.markSubmitted("a", "sig");
  await journal.markClaimed("a", "served");
  journal.close();
  journal = openJournal({ path, caps });
  assert.equal(journal.get("a").amountBase, 20000n);
  assert.equal(journal.get("a").status, "served");
  assert.equal(journal.get("missing"), undefined);
  assert.equal(journal.history({ status: "served" }).length, 1);
  assert.equal(await journal.spentSince(new Date(0)), 20000n);
  journal.close();

  // A key file written and read back, which also loads the Rings hasher.
  const passphrase = "smoke-test passphrase";
  const made = await createProfileKey({ home, profile: "smoke", kind: "agent", passphrase, scryptN: 4096 });
  const read = await profileAddresses({ home, profile: "smoke", kind: "agent", passphrase });
  assert.equal(read.address, made.address);
  assert.equal(read.shieldedAddress, made.shieldedAddress);

  // Hosted sign-in end to end against a fake authorization server, through the real loopback callback server.
  const fake = createServer((req, res) => {
    const base = `http://127.0.0.1:${fake.address().port}`;
    const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/.well-known/oauth-protected-resource/mcp")
      return send(200, { resource: `${base}/mcp`, authorization_servers: [base] });
    if (req.url === "/.well-known/oauth-authorization-server")
      return send(200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        code_challenge_methods_supported: ["S256"],
      });
    if (req.url === "/register") return send(201, { client_id: "smoke" });
    if (req.url === "/token") return send(200, { access_token: "x", token_type: "Bearer", expires_in: 3600 });
    return send(404, {});
  });
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  let callback;
  const session = await hostedLogin({
    home,
    mcpUrl: `http://127.0.0.1:${fake.address().port}/mcp`,
    print: () => {},
    openUrl: (url) => {
      const authorize = new URL(url);
      const back = new URL(authorize.searchParams.get("redirect_uri"));
      back.searchParams.set("state", authorize.searchParams.get("state"));
      back.searchParams.set("code", "code");
      callback = fetch(back).then(async (r) => ({ status: r.status, text: await r.text() }));
    },
    timeoutMs: 10_000,
  });
  const page = await callback;
  assert.equal(page.status, 200);
  assert.ok(page.text.includes("<html"), "the browser gets the whole page before the server stops");
  assert.equal(session.clientId, "smoke");
  fake.closeAllConnections();
  fake.close();

  // A whole paid call over real HTTP, with a stand-in wallet: 402, one transfer, a claim retried with the same body and
  // signature, then 200. Node's fetch treats bodies and redirects differently from Bun's, so both are checked.
  const claims = [];
  let redirect = false;
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const origin = `http://127.0.0.1:${provider.address().port}`;
      const claim = req.headers["payment-signature"];
      if (claim === undefined) {
        const required = {
          x402Version: 2,
          resource: { url: `${origin}/paid`, description: "smoke", mimeType: "application/json" },
          accepts: [
            {
              scheme: "private-transfer",
              network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
              amount: "10000",
              asset: USDC_MINT.devnet,
              payTo: encodeBase58(new Uint8Array(32).fill(7)),
              maxTimeoutSeconds: 300,
              extra: {
                nonce: Buffer.alloc(32, 1).toString("base64url"),
                issuedAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 300_000).toISOString(),
                routeId: "demo--demo",
                receiverShieldedAddress: encodeBase58(new Uint8Array(99).fill(9)),
                ringsProgramId: "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
                bindingMode: "sender_proof",
                claimDomain: "x402-private/claim/v1",
              },
            },
          ],
        };
        return res.writeHead(402, { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") }).end("{}");
      }
      claims.push({ claim, body });
      if (redirect) return res.writeHead(302, { location: "http://127.0.0.1:1/steal" }).end();
      if (claims.length === 1)
        return res
          .writeHead(402, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { code: "TRANSFER_NOT_FOUND", message: "not yet", traceId: "t", retryable: true } }));
      return res.writeHead(200, { "content-type": "text/plain" }).end("served");
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${provider.address().port}`;
  let transfers = 0;
  const wallet = {
    privateTransfer: async (_to, _amount, options) => {
      transfers++;
      const signature = encodeBase58(new Uint8Array(64).fill(transfers + 1));
      await options.onSigned(signature);
      return { signature };
    },
    signExternalMessage: async () => new Uint8Array(64).fill(3),
  };
  const paidJournal = openJournal({ path: ":memory:", caps });
  const paidFetch = createPaidFetch({
    wallet,
    journal: paidJournal,
    caps,
    network: "devnet",
    maxPriceBase: 20000n,
    allowedOrigins: [origin],
    retry: { baseDelayMs: 10, maxDelayMs: 10 },
  });
  const served = await paidFetch(`${origin}/paid`, { method: "POST", body: "payload" });
  assert.equal(served.status, 200);
  assert.equal(await served.text(), "served");
  assert.equal(transfers, 1, "a claim retry never pays again");
  assert.equal(claims.length, 2);
  assert.equal(claims[0].claim, claims[1].claim);
  assert.deepEqual(
    claims.map((c) => c.body),
    ["payload", "payload"],
  );
  assert.equal(paidJournal.history({ status: "served" }).length, 1);
  paidJournal.close();

  // A redirect on the paid request is refused, so the payment header never travels to another origin.
  redirect = true;
  const refusedJournal = openJournal({ path: ":memory:", caps });
  const refused = createPaidFetch({
    wallet,
    journal: refusedJournal,
    caps,
    network: "devnet",
    maxPriceBase: 20000n,
    allowedOrigins: [origin],
  });
  await assert.rejects(refused(`${origin}/paid`), (e) => e.code === "SDK_ORIGIN_NOT_ALLOWED");
  refusedJournal.close();
  provider.closeAllConnections();
  provider.close();

  // The installed command.
  const bin = join(process.cwd(), "node_modules", ".bin", process.platform === "win32" ? "px402.cmd" : "px402");
  const env = { ...process.env, PX402_HOME: home, PX402_PROFILE: "cli", PX402_PASSPHRASE: passphrase };
  assert.ok(execFileSync(bin, ["--help"], { env, encoding: "utf8" }).includes("px402 init"));
  assert.ok(execFileSync(bin, ["init"], { env, encoding: "utf8" }).includes("shielded"));
  assert.ok(
    execFileSync(bin, ["caps", "set", "--per-request", "0.01", "--daily", "1", "--total", "5"], { env, encoding: "utf8" }).includes(
      "caps saved",
    ),
  );

  process.stdout.write(`smoke ok on ${runtime}\n`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
