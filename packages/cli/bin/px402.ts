#!/usr/bin/env bun
// file: packages/cli/bin/px402.ts
import { runCli } from "@px402-tech/sdk";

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
