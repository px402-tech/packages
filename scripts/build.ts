// Builds what npm gets: plain ES modules and type declarations in each package's dist/. Bun is the build tool only;
// the output runs on Node and on Bun. Packages are built in dependency order, because each one reads the previous
// one's declarations.
//   bun run build
import { chmodSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

const PACKAGES = [
  { dir: "types", entries: ["src/index.ts", "src/turnkey.ts"], declarations: true },
  { dir: "sdk", entries: ["src/index.ts"], declarations: true },
  { dir: "cli", entries: ["bin/px402.ts"], declarations: false },
] as const;

/** TypeScript leaves relative specifiers as written; Node's ESM resolution (and `nodenext`) needs the extension. */
function addExtensions(dir: string): void {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".d.ts")) continue;
    const path = join(entry.parentPath, entry.name);
    const text = readFileSync(path, "utf8");
    writeFileSync(
      path,
      text.replace(/((?:from|import\()\s*["'])(\.{1,2}\/[^"']+?)(["'])/g, (_, a, spec: string, z) =>
        spec.endsWith(".js") ? `${a}${spec}${z}` : `${a}${spec}.js${z}`,
      ),
    );
  }
}

for (const pkg of PACKAGES) {
  const cwd = join(ROOT, "packages", pkg.dir);
  const outdir = join(cwd, "dist");
  rmSync(outdir, { recursive: true, force: true });

  const result = await Bun.build({
    entrypoints: pkg.entries.map((e) => join(cwd, e)),
    root: join(cwd, pkg.entries[0].split("/")[0]!),
    outdir,
    target: "node",
    format: "esm",
    // Dependencies stay imports, so npm installs and dedupes them.
    packages: "external",
    splitting: pkg.entries.length > 1,
  });
  if (!result.success) throw new AggregateError(result.logs, `build failed: ${pkg.dir}`);

  if (pkg.declarations) {
    const tsc = Bun.spawnSync([join(ROOT, "node_modules/.bin/tsc"), "-p", "tsconfig.build.json"], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (tsc.exitCode !== 0) throw new Error(`declarations failed: ${pkg.dir}\n${tsc.stdout.toString()}${tsc.stderr.toString()}`);
    addExtensions(outdir);
  } else {
    // The CLI is started by Node, whichever package manager installed it.
    const bin = join(outdir, "px402.js");
    const body = readFileSync(bin, "utf8").replace(/^(#!.*\n|\/\/ @bun.*\n)+/, "");
    writeFileSync(bin, `#!/usr/bin/env node\n${body}`);
    chmodSync(bin, 0o755);
  }
  process.stdout.write(`built @px402-tech/${pkg.dir}\n`);
}
