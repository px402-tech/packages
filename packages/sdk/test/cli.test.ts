import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { formatUsdc, parseUsdc } from "../src/amount";
import { runCli, type CliIo } from "../src/cli";
import { prepareFingerprintFor } from "./helpers";

const home = mkdtempSync(join(tmpdir(), "px402-cli-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function io(env: Record<string, string>, answers: string[] = []): CliIo & { out: string[] } {
  const out: string[] = [];
  return {
    env: { PX402_HOME: home, PX402_PASSPHRASE: "a long enough passphrase", ...env },
    out,
    print: (l) => void out.push(l),
    secret: async () => "a long enough passphrase",
    line: async () => answers.shift() ?? "",
  };
}

describe("amounts", () => {
  test("parseUsdc is exact and rejects excess precision", () => {
    expect(parseUsdc("1")).toBe(1_000_000n);
    expect(parseUsdc("0.000001")).toBe(1n);
    expect(parseUsdc("12.5")).toBe(12_500_000n);
    for (const bad of ["0", "0.0000001", "-1", "1e3", "", "abc", "1.", ".5"]) expect(() => parseUsdc(bad)).toThrow();
    expect(formatUsdc(1_250_000n)).toBe("1.25");
    expect(formatUsdc(3_000_000n)).toBe("3");
  });
});

describe("px402 CLI", () => {
  test("init then address prints the same addresses, and init twice refuses", async () => {
    const a = io({ PX402_PROFILE: "cli1" });
    expect(await runCli(["init"], a)).toBe(0);
    const addr = a.out.find((l) => l.startsWith("address"))?.split(/\s+/)[1];
    const shielded = a.out.find((l) => l.startsWith("shielded"))?.split(/\s+/)[1];
    expect(addr?.length).toBeGreaterThanOrEqual(32);
    expect(shielded?.length).toBeGreaterThan(100);
    const b = io({ PX402_PROFILE: "cli1" });
    expect(await runCli(["address"], b)).toBe(0);
    expect(b.out.join("\n")).toContain(addr ?? "?");
    expect(b.out.join("\n")).toContain(shielded ?? "?");
    await expect(runCli(["init"], io({ PX402_PROFILE: "cli1" }))).rejects.toMatchObject({ code: "SDK_PROFILE_EXISTS" });
  });

  test("--profile overrides PX402_PROFILE", async () => {
    const a = io({ PX402_PROFILE: "ignored" });
    expect(await runCli(["init", "--profile", "cli2"], a)).toBe(0);
    expect(statSync(join(home, "cli2", "key.json")).isFile()).toBe(true);
  });

  test("deposit and split validate their argument before any passphrase or network use", async () => {
    const env = { PX402_PROFILE: "cli1", PX402_NETWORK: "devnet", PX402_HELIUS_RPC_URL: "https://invalid.example/?api-key=x" };
    await expect(runCli(["deposit"], io(env))).rejects.toMatchObject({ code: "SDK_INVALID_AMOUNT" });
    await expect(runCli(["deposit", "0"], io(env))).rejects.toMatchObject({ code: "SDK_INVALID_AMOUNT" });
    await expect(runCli(["deposit", "1.0000001"], io(env))).rejects.toMatchObject({ code: "SDK_INVALID_AMOUNT" });
  });

  test("an unknown command prints help and fails", async () => {
    const a = io({});
    expect(await runCli(["frobnicate"], a)).toBe(1);
    expect(a.out.join("\n")).toContain("px402 init");
  });

  test("owner init and export-seed: the fingerprint is shown, a mismatch exports nothing, a match writes a 0600 file", async () => {
    const env = { PX402_PROFILE: "owner1" };
    const init = io(env);
    expect(await runCli(["owner", "init"], init)).toBe(0);
    expect(init.out.join("\n")).toContain("The spend key stays on this machine");

    const importKey = Buffer.alloc(32, 5).toString("base64url");
    const out = join(home, "export.json");
    const declined = io(env, ["no"]);
    expect(await runCli(["owner", "export-seed", "--to", importKey, "--out", out], declined)).toBe(1);
    expect(declined.out.join("\n")).toContain((await prepareFingerprintFor(importKey)).join(" "));
    await expect(Bun.file(out).exists()).resolves.toBe(false);

    const accepted = io(env, ["yes"]);
    expect(await runCli(["owner", "export-seed", "--to", importKey, "--out", out], accepted)).toBe(0);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const file = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
    expect(Object.keys(file).sort()).toEqual(["ct", "epk", "iv", "v"]);

    await expect(runCli(["owner", "export-seed", "--to", "short"], io(env, ["yes"]))).rejects.toMatchObject({ code: "SDK_CONFIG_INVALID" });
  });
});

describe("px402 caps and pay", () => {
  test("caps set stores the caps locally and rejects an inverted policy", async () => {
    const a = io({ PX402_PROFILE: "caps1" });
    expect(await runCli(["caps", "set", "--per-request", "0.05", "--daily", "0.5", "--total", "1"], a)).toBe(0);
    expect(a.out.join("\n")).toContain("per request 0.05, daily 0.5, total 1 USDC");
    const file = JSON.parse(readFileSync(join(home, "caps1", "caps.json"), "utf8")) as Record<string, unknown>;
    expect(file).toMatchObject({ perRequestBase: "50000", dailyBase: "500000", totalBase: "1000000" });
    expect(statSync(join(home, "caps1", "caps.json")).mode & 0o777).toBe(0o600);
    await expect(
      runCli(["caps", "set", "--per-request", "1", "--daily", "0.5", "--total", "2"], io({ PX402_PROFILE: "caps1" })),
    ).rejects.toThrow("per-request cap exceeds daily cap");
    await expect(runCli(["caps", "set", "--daily", "1"], io({ PX402_PROFILE: "caps1" }))).rejects.toThrow("usage: px402 caps set");
  });

  test("pay with no caps set refuses before it opens the wallet or touches the network", async () => {
    const env = {
      PX402_PROFILE: "nocaps",
      PX402_NETWORK: "devnet",
      PX402_HELIUS_RPC_URL: "http://127.0.0.1:1",
      PX402_MAX_PRICE_BASE: "100000",
    };
    await expect(runCli(["pay", "http://localhost:1/x402/paid/demo"], io(env))).rejects.toThrow("no spending caps are set");
  });
});
