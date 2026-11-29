import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { evaluateCaps, openJournal, type CapsPolicy } from "../src";

const dir = mkdtempSync(join(tmpdir(), "px402-journal-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const caps = (over: Partial<CapsPolicy> = {}): CapsPolicy => ({
  perRequestBase: 10_000n,
  dailyBase: 100_000n,
  totalBase: 1_000_000n,
  ...over,
});
const input = (n: number, over: Record<string, unknown> = {}) => ({
  nonce: `nonce-${n}`,
  origin: "https://p.example",
  routeId: "demo",
  amountBase: 10_000n,
  traceId: `trace-${n}`,
  ...over,
});

describe("caps policy", () => {
  const base = { amountBase: 10_000n, origin: "https://p.example", spentDayBase: 0n, spentTotalBase: 0n, spentOriginDayBase: 0n };
  test("each cap is checked, boundaries inclusive", () => {
    expect(evaluateCaps(caps(), base)).toEqual({ ok: true });
    expect(evaluateCaps(caps(), { ...base, amountBase: 10_001n })).toEqual({ ok: false, reason: "per_request" });
    expect(evaluateCaps(caps(), { ...base, spentDayBase: 90_000n })).toEqual({ ok: true });
    expect(evaluateCaps(caps(), { ...base, spentDayBase: 90_001n })).toEqual({ ok: false, reason: "daily" });
    expect(evaluateCaps(caps(), { ...base, spentTotalBase: 990_001n })).toEqual({ ok: false, reason: "total" });
    const withOrigin = caps({ perOriginDailyBase: { "https://p.example": 15_000n } });
    expect(evaluateCaps(withOrigin, { ...base, spentOriginDayBase: 5_001n })).toEqual({ ok: false, reason: "origin_daily" });
    expect(evaluateCaps(withOrigin, { ...base, origin: "https://other.example", spentOriginDayBase: 99_999n })).toEqual({ ok: true });
  });
});

describe("journal", () => {
  test("50 concurrent reserves under a daily cap worth 10 reserve exactly 10", async () => {
    const j = openJournal({ path: join(dir, "a.sqlite"), caps: caps() });
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => j.reserve(input(i))));
    expect(results.filter((r) => r === "reserved")).toHaveLength(10);
    expect(results.filter((r) => r === "cap_exceeded")).toHaveLength(40);
    expect(await j.spentSince(new Date(0))).toBe(100_000n);
    j.close();
  });

  test("a duplicate nonce returns duplicate and does not spend twice", async () => {
    const j = openJournal({ path: ":memory:", caps: caps() });
    expect(await j.reserve(input(1))).toBe("reserved");
    expect(await j.reserve(input(1))).toBe("duplicate");
    expect(await j.spentSince(new Date(0))).toBe(10_000n);
    j.close();
  });

  test("a release before signing gives the room back; a submitted payment keeps counting", async () => {
    const j = openJournal({ path: ":memory:", caps: caps({ dailyBase: 10_000n }) });
    expect(await j.reserve(input(1))).toBe("reserved");
    expect(await j.reserve(input(2))).toBe("cap_exceeded");
    await j.release("nonce-1", "build_failed");
    expect(j.get("nonce-1")?.status).toBe("released");
    expect(await j.reserve(input(2))).toBe("reserved");
    await j.markSubmitted("nonce-2", "sig-2");
    await j.release("nonce-2", "too late"); // release only applies before signing
    expect(j.get("nonce-2")).toMatchObject({ status: "submitted", signature: "sig-2" });
    expect(await j.reserve(input(3))).toBe("cap_exceeded");
    j.close();
  });

  test("markClaimed records served and rejected with the code; history filters", async () => {
    const j = openJournal({ path: ":memory:", caps: caps() });
    await j.reserve(input(1));
    await j.reserve(input(2, { origin: "https://q.example" }));
    await j.markSubmitted("nonce-1", "s1");
    await j.markClaimed("nonce-1", "served");
    await j.markSubmitted("nonce-2", "s2");
    await j.markClaimed("nonce-2", "rejected", "TRANSFER_AMOUNT_TOO_LOW");
    expect(j.get("nonce-2")).toMatchObject({
      status: "rejected",
      code: "TRANSFER_AMOUNT_TOO_LOW",
      traceId: "trace-2",
      amountBase: 10_000n,
    });
    expect(j.history({ status: "served" }).map((p) => p.nonce)).toEqual(["nonce-1"]);
    expect(j.history({ origin: "https://q.example" }).map((p) => p.nonce)).toEqual(["nonce-2"]);
    j.close();
  });

  test("the daily window is rolling 24 hours; the total cap is not", async () => {
    let t = Date.parse("2026-01-01T00:00:00Z");
    const j = openJournal({ path: ":memory:", caps: caps({ dailyBase: 10_000n, totalBase: 20_000n }), now: () => new Date(t) });
    expect(await j.reserve(input(1))).toBe("reserved");
    t += 25 * 3600_000;
    expect(await j.reserve(input(2))).toBe("reserved");
    t += 25 * 3600_000;
    expect(await j.reserve(input(3))).toBe("cap_exceeded"); // 30 000 would exceed the total of 20 000
    j.close();
  });

  test("several processes on one file reserve exactly the cap's worth (BEGIN IMMEDIATE)", async () => {
    const path = join(dir, "shared.sqlite");
    openJournal({ path, caps: caps() }).close(); // create the schema once
    const worker = join(import.meta.dir, "support", "journal-worker.ts");
    const procs = Array.from({ length: 4 }, (_, p) => Bun.spawn(["bun", worker, path, String(p)], { stdout: "pipe", stderr: "pipe" }));
    const outputs = await Promise.all(procs.map(async (p) => (await new Response(p.stdout).text()).trim()));
    await Promise.all(procs.map((p) => p.exited));
    expect(outputs.reduce((sum, o) => sum + Number(o), 0)).toBe(10);
    const j = openJournal({ path, caps: caps() });
    expect(await j.spentSince(new Date(0))).toBe(100_000n);
    j.close();
  });
});
