#!/usr/bin/env bun
// file: packages/cli/bin/px402.ts
import { runCli } from "@px402-tech/sdk";

// Node calls its built-in SQLite experimental and says so on every run that opens the journal. Only that line is
// dropped; it is read lazily, so this is in place before it can be printed.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: never[]) => {
  if (!String(warning).includes("SQLite is an experimental feature")) emitWarning(warning, ...rest);
}) as typeof process.emitWarning;

try {
  process.exitCode = await runCli(process.argv.slice(2));
} catch (e) {
  // Message and cause chain only (codes help diagnose Rings SDK failures); no stack, and any api-key query value is redacted.
  const parts: string[] = [];
  for (let cur: unknown = e, i = 0; cur !== undefined && cur !== null && i < 5; i++) {
    const code = (cur as { code?: unknown }).code;
    const msg = cur instanceof Error ? cur.message : String(cur);
    parts.push(typeof code === "string" && code !== msg ? `${code}: ${msg}` : msg);
    cur = (cur as { cause?: unknown }).cause;
  }
  process.stderr.write(`px402: ${parts.join(" <- ").replace(/api-key=[^&\s"')]*/g, "api-key=REDACTED")}\n`);
  process.exitCode = 1;
}
