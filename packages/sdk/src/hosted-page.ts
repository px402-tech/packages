// file: packages/sdk/src/hosted-page.ts
// The page `px402 hosted login` shows in the browser once the sign-in comes back to 127.0.0.1. It follows the px402
// brand (packages/ui tokens: canvas, hairline panel with corner ticks, mono eyebrows, readout rows) and matches the
// consent screen the user just left. Self-contained: no font, script or image is fetched, so this local page makes no
// request anywhere. Every interpolated value is escaped.

export type CallbackPageKind = "connected" | "declined" | "refused" | "foreign";

const TOKENS = {
  canvas: "#05080e",
  surface: "#0a0f19",
  text: "#c6d3e8",
  muted: "#7f8ea8",
  strong: "#f4f7fc",
  accent: "#2f85fe",
  accentText: "#6aa8ff",
  devnet: "#f2b65a",
  success: "#34d399",
  danger: "#ef4444",
  line: "rgba(47,133,254,0.28)",
  lineStrong: "rgba(47,133,254,0.55)",
} as const;

const escape = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

interface Copy {
  readonly eyebrow: string;
  readonly title: string;
  readonly titleAccent: string;
  readonly chip: string;
  readonly chipColor: string;
  readonly body: string;
  readonly rows: readonly (readonly [string, string])[];
  readonly next: string | null;
}

function copyFor(kind: CallbackPageKind, connector: string): Copy {
  switch (kind) {
    case "connected":
      return {
        eyebrow: "CLI connected",
        title: "px402 CLI",
        titleAccent: "is connected",
        chip: "Connected",
        chipColor: TOKENS.success,
        body: "The terminal has your sign-in. Your hosted agents' keys, caps and balances stay on the px402 server.",
        rows: [
          ["Connector", connector],
          ["Stored here", "sign-in only, no wallet key"],
          ["Ends", "on px402 hosted logout, or 30 days"],
        ],
        next: "px402 hosted agents",
      };
    case "declined":
      return {
        eyebrow: "Sign-in stopped",
        title: "Nothing",
        titleAccent: "was connected",
        chip: "Declined",
        chipColor: TOKENS.muted,
        body: "You declined in px402, so the CLI holds nothing. Run the sign-in again whenever you want to connect.",
        rows: [["Connector", connector]],
        next: "px402 hosted login",
      };
    case "refused":
      return {
        eyebrow: "Sign-in refused",
        title: "This answer",
        titleAccent: "was refused",
        chip: "Refused",
        chipColor: TOKENS.danger,
        body: "The sign-in came back from a server the CLI did not ask, so it kept nothing. Return to the terminal.",
        rows: [["Expected", connector]],
        next: null,
      };
    case "foreign":
      return {
        eyebrow: "Not this sign-in",
        title: "This link",
        titleAccent: "is not for this CLI",
        chip: "Ignored",
        chipColor: TOKENS.muted,
        body: "It does not belong to the sign-in running in your terminal, so the CLI ignored it and is still waiting.",
        rows: [],
        next: null,
      };
  }
}

export function callbackPage(kind: CallbackPageKind, connectorHost: string): string {
  const c = copyFor(kind, connectorHost);
  const rows = c.rows
    .map(
      ([label, value]) =>
        `<div class="row"><span class="label">&gt; ${escape(label)}</span><span class="dots"></span><span class="value">${escape(value)}</span></div>`,
    )
    .join("");
  const next =
    c.next === null
      ? ""
      : `<p class="eyebrow">// Next, in your terminal</p><pre class="cmd"><span class="prompt">$</span> ${escape(c.next)}</pre>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="robots" content="noindex">
<title>px402 CLI: ${escape(c.chip)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px;
    background: ${TOKENS.canvas}; color: ${TOKENS.text};
    font: 15px/1.55 Geist, "Space Grotesk", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  .mono, .eyebrow, .chip, .row, .cmd, .foot { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .panel {
    position: relative; width: 100%; max-width: 560px; padding: 40px 36px 32px;
    background: ${TOKENS.surface}; border: 1px solid ${TOKENS.line};
  }
  .panel::before, .panel::after { content: ""; position: absolute; width: 10px; height: 10px; }
  .panel::before { top: -1px; left: -1px; border-top: 2px solid ${TOKENS.lineStrong}; border-left: 2px solid ${TOKENS.lineStrong}; }
  .panel::after { bottom: -1px; right: -1px; border-bottom: 2px solid ${TOKENS.lineStrong}; border-right: 2px solid ${TOKENS.lineStrong}; }
  .top { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .eyebrow { margin: 0; color: ${TOKENS.accentText}; font-size: 12.5px; letter-spacing: 0.22em; text-transform: uppercase; }
  .chips { display: flex; gap: 8px; }
  .chip { font-size: 11px; letter-spacing: 0.18em; text-transform: uppercase; padding: 4px 10px; border: 1px solid currentColor; }
  .chip.devnet { color: ${TOKENS.devnet}; }
  .chip.state { color: ${c.chipColor}; }
  h1 {
    margin: 18px 0 14px; font: 400 40px/1.04 "Space Grotesk", Geist, ui-sans-serif, system-ui, sans-serif;
    letter-spacing: -0.05em; color: ${TOKENS.strong};
  }
  h1 em { color: ${TOKENS.accentText}; font-style: italic; }
  .body { margin: 0 0 26px; color: ${TOKENS.text}; }
  .readout { display: grid; gap: 12px; margin: 0 0 28px; }
  .row { display: flex; align-items: baseline; gap: 10px; font-size: 13.5px; }
  .label { color: ${TOKENS.muted}; letter-spacing: 0.14em; text-transform: uppercase; white-space: nowrap; }
  .dots { flex: 1; min-width: 16px; border-bottom: 1px dotted ${TOKENS.lineStrong}; transform: translateY(-4px); }
  .value { color: ${TOKENS.strong}; text-align: right; overflow-wrap: anywhere; }
  .cmd {
    margin: 10px 0 26px; padding: 14px 16px; background: ${TOKENS.canvas}; border: 1px solid ${TOKENS.line};
    color: ${TOKENS.strong}; font-size: 14px; white-space: pre-wrap; overflow-wrap: anywhere;
  }
  .prompt { color: ${TOKENS.accent}; }
  .foot { margin: 0; padding-top: 18px; border-top: 1px solid ${TOKENS.line}; color: ${TOKENS.muted}; font-size: 12.5px; }
  .brand { color: ${TOKENS.strong}; }
  @media (max-width: 480px) {
    .panel { padding: 30px 20px 24px; }
    h1 { font-size: 32px; }
    .row { flex-wrap: wrap; }
    .dots { display: none; }
    .value { text-align: left; width: 100%; }
  }
</style>
</head>
<body>
<main class="panel" role="main">
  <div class="top">
    <p class="eyebrow">// ${escape(c.eyebrow)}</p>
    <div class="chips"><span class="chip devnet">Devnet</span><span class="chip state">${escape(c.chip)}</span></div>
  </div>
  <h1>${escape(c.title)} <em>${escape(c.titleAccent)}</em></h1>
  <p class="body">${escape(c.body)}</p>
  ${rows === "" ? "" : `<div class="readout">${rows}</div>`}
  ${next}
  <p class="foot"><span class="brand">px402</span> · You can close this tab and return to the terminal.</p>
</main>
</body>
</html>`;
}
