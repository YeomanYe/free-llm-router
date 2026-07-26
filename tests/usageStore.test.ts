import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UsageEntry } from "../src/types.js";
import { aggregate, defaultUsagePath, FileUsageStore } from "../src/usageStore.js";

// A fixed clock so the daily-bucket assertions are deterministic. All ts values
// below are derived from these UTC day boundaries.
const DAY1 = Date.parse("2026-01-10T08:00:00.000Z"); // 2026-01-10
const DAY1_LATE = Date.parse("2026-01-10T23:30:00.000Z"); // still 2026-01-10 (UTC)
const DAY2 = Date.parse("2026-01-11T02:00:00.000Z"); // 2026-01-11

function entry(over: Partial<UsageEntry> = {}): UsageEntry {
  return {
    ts: DAY1,
    provider: "groq",
    model: "llama-3.1-8b",
    ok: true,
    promptTokens: 10,
    completionTokens: 20,
    totalTokens: 30,
    latencyMs: 100,
    ...over,
  };
}

describe("aggregate()", () => {
  it("returns an empty, zeroed aggregate for no entries", () => {
    const agg = aggregate([]);
    expect(agg.rows).toEqual([]);
    expect(agg.daily).toEqual([]);
    expect(agg.entryCount).toBe(0);
    expect(agg.totals).toEqual({
      requests: 0,
      successes: 0,
      errors: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    });
  });

  it("groups by provider by default and sums counters", () => {
    const agg = aggregate([
      entry({ provider: "groq", totalTokens: 30 }),
      entry({ provider: "groq", ok: false, promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
      entry({ provider: "gemini", totalTokens: 5 }),
    ]);
    expect(agg.by).toBe("provider");
    const groq = agg.rows.find((r) => r.key === "groq");
    expect(groq).toMatchObject({ requests: 2, successes: 1, errors: 1, totalTokens: 30 });
    const gemini = agg.rows.find((r) => r.key === "gemini");
    expect(gemini).toMatchObject({ requests: 1, successes: 1, errors: 0, totalTokens: 5 });
  });

  it("groups by provider/model when by=model", () => {
    const agg = aggregate(
      [
        entry({ provider: "groq", model: "a" }),
        entry({ provider: "groq", model: "b" }),
        entry({ provider: "groq", model: "a" }),
      ],
      { by: "model" },
    );
    expect(agg.by).toBe("model");
    expect(agg.rows.find((r) => r.key === "groq/a")?.requests).toBe(2);
    expect(agg.rows.find((r) => r.key === "groq/b")?.requests).toBe(1);
  });

  it("sorts rows by totalTokens descending", () => {
    const agg = aggregate([
      entry({ provider: "small", totalTokens: 5 }),
      entry({ provider: "big", totalTokens: 500 }),
      entry({ provider: "mid", totalTokens: 50 }),
    ]);
    expect(agg.rows.map((r) => r.key)).toEqual(["big", "mid", "small"]);
  });

  it("averages latency over successful calls only", () => {
    const agg = aggregate([
      entry({ ok: true, latencyMs: 100 }),
      entry({ ok: true, latencyMs: 300 }),
      // An error must not drag the average — it contributes 0 latency but is not
      // counted in the denominator.
      entry({ ok: false, latencyMs: 0 }),
    ]);
    expect(agg.rows[0]?.avgLatencyMs).toBe(200);
  });

  it("buckets a UTC day time-series ascending", () => {
    const agg = aggregate([
      entry({ ts: DAY2, totalTokens: 7 }),
      entry({ ts: DAY1, totalTokens: 3 }),
      entry({ ts: DAY1_LATE, totalTokens: 4 }),
    ]);
    expect(agg.daily.map((d) => d.date)).toEqual(["2026-01-10", "2026-01-11"]);
    expect(agg.daily[0]).toMatchObject({ date: "2026-01-10", requests: 2, totalTokens: 7 });
    expect(agg.daily[1]).toMatchObject({ date: "2026-01-11", requests: 1, totalTokens: 7 });
  });

  it("computes grand totals across every entry", () => {
    const agg = aggregate([
      entry({ promptTokens: 10, completionTokens: 20, totalTokens: 30 }),
      entry({ ok: false, promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
    ]);
    expect(agg.totals).toEqual({
      requests: 2,
      successes: 1,
      errors: 1,
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
    });
    expect(agg.entryCount).toBe(2);
  });

  it("filters by since/until (inclusive) and echoes the window", () => {
    const agg = aggregate([entry({ ts: DAY1 }), entry({ ts: DAY2 })], { since: DAY2 });
    expect(agg.entryCount).toBe(1);
    expect(agg.since).toBe(DAY2);
    expect(agg.daily.map((d) => d.date)).toEqual(["2026-01-11"]);
  });

  it("filters by provider", () => {
    const agg = aggregate([entry({ provider: "groq" }), entry({ provider: "gemini" })], {
      provider: "gemini",
    });
    expect(agg.entryCount).toBe(1);
    expect(agg.rows.map((r) => r.key)).toEqual(["gemini"]);
  });
});

describe("FileUsageStore", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "flr-usage-"));
    path = join(dir, "usage.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("round-trips recorded entries through query()", async () => {
    const store = new FileUsageStore({ path });
    store.record(entry({ provider: "groq", totalTokens: 30 }));
    store.record(entry({ provider: "gemini", totalTokens: 5 }));

    const agg = await store.query();
    expect(agg.entryCount).toBe(2);
    expect(agg.totals.totalTokens).toBe(35);
  });

  it("appends (accumulates) rather than overwriting", async () => {
    const store = new FileUsageStore({ path });
    for (let i = 0; i < 20; i += 1) store.record(entry());
    expect((await store.query()).entryCount).toBe(20);
  });

  it("accumulates across independent instances sharing the path (multi-process)", async () => {
    // Two FileUsageStore instances on the same file model two `flr` processes
    // writing concurrently — append-only means neither clobbers the other.
    const a = new FileUsageStore({ path });
    const b = new FileUsageStore({ path });
    a.record(entry({ provider: "a" }));
    b.record(entry({ provider: "b" }));
    a.record(entry({ provider: "a" }));

    const agg = await new FileUsageStore({ path }).query();
    expect(agg.entryCount).toBe(3);
    expect(agg.rows.find((r) => r.key === "a")?.requests).toBe(2);
    expect(agg.rows.find((r) => r.key === "b")?.requests).toBe(1);
  });

  it("skips a malformed/truncated trailing line instead of throwing", async () => {
    const store = new FileUsageStore({ path });
    store.record(entry({ totalTokens: 30 }));
    // Simulate a crash mid-append: a partial JSON fragment with no newline.
    writeFileSync(path, `${readFileSync(path, "utf8")}{"ts":123,"provider":"gro`);

    const agg = await store.query();
    expect(agg.entryCount).toBe(1);
    expect(agg.totals.totalTokens).toBe(30);
  });

  it("returns an empty aggregate when the file does not exist", async () => {
    const store = new FileUsageStore({ path: join(dir, "nope.jsonl") });
    const agg = await store.query();
    expect(agg.entryCount).toBe(0);
    expect(agg.rows).toEqual([]);
  });

  it("creates missing parent directories on first record", async () => {
    const nested = join(dir, "deep", "nested", "usage.jsonl");
    const store = new FileUsageStore({ path: nested });
    store.record(entry());
    expect(existsSync(nested)).toBe(true);
    expect((await store.query()).entryCount).toBe(1);
  });

  it("reset() clears persisted history", async () => {
    const store = new FileUsageStore({ path });
    store.record(entry());
    store.reset();
    expect((await store.query()).entryCount).toBe(0);
  });

  it("record() is best-effort and never throws on an unwritable path", () => {
    // A path whose parent is an existing *file* (not a dir) can't be created.
    const asFile = join(dir, "usage.jsonl");
    writeFileSync(asFile, "");
    const store = new FileUsageStore({ path: join(asFile, "child.jsonl") });
    expect(() => store.record(entry())).not.toThrow();
  });
});

describe("defaultUsagePath()", () => {
  const saved = process.env.FLR_USAGE_FILE;
  afterEach(() => {
    if (saved === undefined) delete process.env.FLR_USAGE_FILE;
    else process.env.FLR_USAGE_FILE = saved;
  });

  it("honors FLR_USAGE_FILE when set", () => {
    process.env.FLR_USAGE_FILE = "/custom/usage.jsonl";
    expect(defaultUsagePath()).toBe("/custom/usage.jsonl");
  });

  it("falls back to ~/.flr/usage.jsonl", () => {
    delete process.env.FLR_USAGE_FILE;
    expect(defaultUsagePath().replace(/\\/g, "/")).toMatch(/\/\.flr\/usage\.jsonl$/);
  });
});
