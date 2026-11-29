// file: packages/sdk/src/prompt.ts
// Passphrase prompt that does not echo. Falls back to reading one line when stdin is not a terminal.
import { createInterface } from "node:readline";
import { AgentError } from "./errors";

export async function promptSecret(question: string): Promise<string> {
  process.stderr.write(question);
  if (!process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin });
    const line = await new Promise<string>((resolve) => rl.once("line", resolve));
    rl.close();
    process.stderr.write("\n");
    return line;
  }
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise<string>((resolve, reject) => {
    let text = "";
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          resolve(text);
          return;
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          stdin.off("data", onData);
          reject(new AgentError("SDK_CONFIG_INVALID", "cancelled"));
          return;
        }
        text = ch === "\u007f" ? text.slice(0, -1) : text + ch;
      }
    };
    stdin.on("data", onData);
  });
}

export async function promptLine(question: string): Promise<string> {
  process.stderr.write(question);
  const rl = createInterface({ input: process.stdin });
  const line = await new Promise<string>((resolve) => rl.once("line", resolve));
  rl.close();
  return line;
}
