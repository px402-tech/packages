// Child process for the cross-process journal test: tries 25 reservations, prints how many were granted.
import { openJournal } from "../../src";

const [path, worker] = process.argv.slice(2);
const j = openJournal({ path: path ?? "", caps: { perRequestBase: 10_000n, dailyBase: 100_000n, totalBase: 1_000_000n } });
let granted = 0;
for (let i = 0; i < 25; i++) {
  const r = await j.reserve({ nonce: `w${worker}-${i}`, origin: "https://p.example", routeId: "demo", amountBase: 10_000n, traceId: "t" });
  if (r === "reserved") granted += 1;
}
j.close();
process.stdout.write(String(granted));
