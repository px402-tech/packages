// file: packages/sdk/test/cli-help.test.ts
// Every platform command is in the help, `--help` exits 0 wherever it appears, and a malformed platform command is refused
// before any passphrase prompt or network call (the io below throws on both).
import { describe, expect, test } from "bun:test";
import { runCli, type CliIo } from "../src/cli";

function io(): CliIo & { out: string[] } {
  const out: string[] = [];
  const never = async (): Promise<string> => {
    throw new Error("prompted");
  };
  return {
    env: { PX402_HOME: "/nonexistent-px402-home" },
    out,
    print: (l) => void out.push(l),
    secret: never,
    line: never,
    fetch: (async () => {
      throw new Error("network");
    }) as unknown as typeof fetch,
  };
}

const UUID = "aaaaaaaa-1111-4111-8111-111111111111";

const COMMANDS = [
  "px402 identity init --sub-org <uuid> --user <uuid> --import",
  "px402 identity show",
  "px402 me",
  "px402 provider org create --slug <slug> --name <name>",
  "px402 provider org show --org <orgId>",
  "px402 provider domain add <hostname> --org <orgId>",
  "px402 provider domain check <domainId>",
  "px402 provider create --org <orgId> --slug <slug> --name <name> [--description <text>] --domain <domainId>",
  "px402 provider upstream set --provider <id> --upstream <url> [--domain <domainId>]",
  "px402 provider secret rotate --provider <id>",
  "px402 provider receiver import --provider <id> [--yes]",
  "px402 provider routes import <file.json> --provider <id>",
  "px402 provider routes submit --provider <id>",
  "px402 provider earnings --provider <id> [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>]",
  "px402 provider refunds --provider <id>",
  "px402 admin queue",
  "px402 admin approve <org|route-version> <id>",
  "px402 admin approve provider <id> --domain <domainId> --upstream <url>",
  "px402 admin reject <org|provider|route-version> <id> --reason <text>",
  "px402 admin suspend <org|provider|route> <id> --reason <text>",
  "px402 admin unsuspend <org|provider|route> <id>",
];

describe("px402 --help", () => {
  test("lists every platform command and the platform env vars", async () => {
    const a = io();
    expect(await runCli(["--help"], a)).toBe(0);
    const help = a.out.join("\n");
    for (const c of COMMANDS) expect(help).toContain(c);
    expect(help).toContain("PX402_PLATFORM_URL");
    expect(help).toContain("PX402_TURNKEY_API_URL");
  });

  test("exits 0 after any command, -h included, and no command at all exits 1", async () => {
    for (const argv of [
      ["provider", "--help"],
      ["admin", "approve", "--help"],
      ["identity", "init", "-h"],
      ["me", "--help"],
    ]) {
      const a = io();
      expect(await runCli(argv, a)).toBe(0);
      expect(a.out.join("\n")).toContain("px402 admin queue");
    }
    expect(await runCli([], io())).toBe(1);
  });
});

describe("usage errors come before any prompt or network call", () => {
  const cases: [string, string[]][] = [
    ["identity init without --import", ["identity", "init", "--sub-org", UUID, "--user", UUID]],
    ["identity init with an uppercase uuid", ["identity", "init", "--sub-org", UUID.toUpperCase(), "--user", UUID, "--import"]],
    ["identity with no subcommand", ["identity"]],
    ["org create without --name", ["provider", "org", "create", "--slug", "acme"]],
    ["domain add without --org", ["provider", "domain", "add", "api.example.com"]],
    ["domain check without an id", ["provider", "domain", "check"]],
    ["create without --upstream", ["provider", "create", "--org", "o", "--slug", "s", "--name", "n", "--domain", "d"]],
    ["upstream without set", ["provider", "upstream", "--provider", "p", "--upstream", "https://x.example"]],
    ["secret without --provider", ["provider", "secret", "rotate"]],
    ["receiver with a path-like id", ["provider", "receiver", "import", "--provider", "../admin"]],
    ["routes import without a file", ["provider", "routes", "import", "--provider", "p"]],
    ["unknown provider subcommand", ["provider", "frobnicate"]],
    ["admin reject without --reason", ["admin", "reject", "org", "01JPX402000000000000000000"]],
    ["admin suspend of a route version", ["admin", "suspend", "route-version", "x", "--reason", "r"]],
    ["admin approve of a route", ["admin", "approve", "route", "x"]],
    ["admin approve without an id", ["admin", "approve", "org"]],
    ["admin approve of a provider without --upstream", ["admin", "approve", "provider", "01JPX402000000000000000001", "--domain", "d"]],
    ["unknown admin action", ["admin", "delete", "org", "x"]],
  ];
  for (const [name, argv] of cases)
    test(name, async () => {
      await expect(runCli(argv, io())).rejects.toMatchObject({ code: "SDK_CONFIG_INVALID" });
    });

  test("an admin command with PX402_PASSPHRASE set: refused before any prompt, key read or network call", async () => {
    for (const argv of [
      ["admin", "queue"],
      ["admin", "approve", "org", "01JPX402000000000000000000"],
    ]) {
      const withEnv = { ...io(), env: { PX402_HOME: "/nonexistent-px402-home", PX402_PASSPHRASE: "p".repeat(16) } };
      await expect(runCli(argv, withEnv)).rejects.toMatchObject({
        code: "SDK_CONFIG_INVALID",
        message: expect.stringContaining("PX402_PASSPHRASE"),
      });
    }
  });
});
