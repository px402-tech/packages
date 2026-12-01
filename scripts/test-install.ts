// Packs the three built packages and installs the tarballs into a fresh project with one package manager, then runs
// the smoke test there with Node. Run `bun run build` first.
//   bun scripts/test-install.ts <npm|pnpm|yarn|bun>
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const MANAGERS = ["npm", "pnpm", "yarn", "bun"] as const;
const manager = MANAGERS.find((m) => m === process.argv[2]);
if (manager === undefined) throw new Error(`usage: bun scripts/test-install.ts <${MANAGERS.join("|")}>`);

function run(cmd: string[], cwd: string): string {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, CI: "1" } });
  const output = `${r.stdout.toString()}${r.stderr.toString()}`;
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed in ${cwd}\n${output}`);
  return output;
}

const work = mkdtempSync(join(tmpdir(), "px402-install-"));
try {
  const tarballs: Record<string, string> = {};
  for (const dir of ["types", "sdk", "cli"]) {
    const [packed] = JSON.parse(run(["npm", "pack", "--json", "--pack-destination", work], join(ROOT, "packages", dir))) as [
      { filename: string },
    ];
    tarballs[`@px402-tech/${dir}`] = `file:${join(work, packed.filename.replace(/^@/, "").replace("/", "-"))}`;
  }
  // Not published yet, so every reference between the three is pointed at its tarball; each manager has its own key.
  const manifest = {
    name: "px402-consumer",
    private: true,
    type: "module",
    dependencies: tarballs,
    overrides: tarballs,
    resolutions: tarballs,
    pnpm: { overrides: tarballs },
  };
  writeFileSync(join(work, "package.json"), JSON.stringify(manifest, null, 2));
  if (manager === "pnpm")
    writeFileSync(
      join(work, "pnpm-workspace.yaml"),
      `overrides:\n${Object.entries(tarballs)
        .map(([k, v]) => `  "${k}": "${v}"`)
        .join("\n")}\n`,
    );
  const install = {
    npm: ["npm", "install", "--no-audit", "--no-fund"],
    pnpm: ["pnpm", "install", "--ignore-scripts"],
    yarn: ["yarn", "install", "--no-lockfile"],
    bun: ["bun", "install"],
  }[manager];
  run(install, work);
  cpSync(join(ROOT, "scripts/smoke.mjs"), join(work, "smoke.mjs"));
  process.stdout.write(`${manager}: ${run(["node", "smoke.mjs"], work).trim()}\n`);
  if (manager === "bun") process.stdout.write(`${manager}: ${run(["bun", "smoke.mjs"], work).trim()}\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
