import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

import type {
  AggregatedUsage,
  DailyUsagePoint,
  UsageAggregateRow,
  UsageEntry,
  UsageFilter,
  UsageStore,
  UsageTotals,
} from "./types.js";

// UTC day key ("YYYY-MM-DD") for a timestamp. UTC (not local) so buckets are
// stable regardless of where the CLI runs and match across machines sharing a
// synced usage file.
function dayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    successes: 0,
    errors: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
}

/**
 * Pure fold from raw entries to the aggregate both the CLI and any future HTTP
 * endpoint render. No IO. Groups by provider (default) or `provider/model`,
 * builds a daily time-series, and computes grand totals — all in one pass over
 * the filtered entries.
 */
export function aggregate(entries: UsageEntry[], filter: UsageFilter = {}): AggregatedUsage {
  const by = filter.by ?? "provider";
  const rows = new Map<string, UsageAggregateRow & { _latSum: number }>();
  const daily = new Map<string, DailyUsagePoint>();
  const totals = emptyTotals();
  let entryCount = 0;

  for (const e of entries) {
    if (filter.since !== undefined && e.ts < filter.since) continue;
    if (filter.until !== undefined && e.ts > filter.until) continue;
    if (filter.provider !== undefined && e.provider !== filter.provider) continue;
    entryCount += 1;

    const key = by === "model" ? `${e.provider}/${e.model}` : e.provider;
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        requests: 0,
        successes: 0,
        errors: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        avgLatencyMs: 0,
        _latSum: 0,
      };
      rows.set(key, row);
    }

    const day = dayKey(e.ts);
    let point = daily.get(day);
    if (!point) {
      point = { date: day, requests: 0, successes: 0, errors: 0, totalTokens: 0 };
      daily.set(day, point);
    }

    row.requests += 1;
    point.requests += 1;
    totals.requests += 1;
    row.promptTokens += e.promptTokens;
    row.completionTokens += e.completionTokens;
    row.totalTokens += e.totalTokens;
    point.totalTokens += e.totalTokens;
    totals.promptTokens += e.promptTokens;
    totals.completionTokens += e.completionTokens;
    totals.totalTokens += e.totalTokens;
    if (e.ok) {
      row.successes += 1;
      point.successes += 1;
      totals.successes += 1;
      // Latency only meaningful for successes — accumulate for the mean below.
      row._latSum += e.latencyMs;
    } else {
      row.errors += 1;
      point.errors += 1;
      totals.errors += 1;
    }
  }

  const rowList: UsageAggregateRow[] = [...rows.values()]
    .map(({ _latSum, ...r }) => ({
      ...r,
      avgLatencyMs: r.successes > 0 ? Math.round(_latSum / r.successes) : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const dailyList = [...daily.values()].sort((a, b) => a.date.localeCompare(b.date));

  return {
    by,
    rows: rowList,
    daily: dailyList,
    totals,
    entryCount,
    ...(filter.since !== undefined ? { since: filter.since } : {}),
    ...(filter.until !== undefined ? { until: filter.until } : {}),
  };
}

/** Resolve the default usage log path: `$FLR_USAGE_FILE` or `~/.flr/usage.jsonl`. */
export function defaultUsagePath(): string {
  const override = process.env.FLR_USAGE_FILE;
  if (override) return override;
  return resolve(homedir(), ".flr", "usage.jsonl");
}

/**
 * File-backed UsageStore using append-only JSONL (one entry per line).
 *
 * Why append-only rather than read-modify-write a single JSON blob:
 * `flr race`/`broadcast` fire many calls at once, and several `flr` processes
 * may run concurrently. Each record is a single `appendFileSync` of one short
 * line opened with O_APPEND, so writes from concurrent callers/processes
 * accumulate without interleaving or clobbering — no locking, no lost updates.
 * A read-modify-write of one JSON object would drop writes under the same load.
 * The full timestamp on every line keeps the door open for time-series views.
 */
export class FileUsageStore implements UsageStore {
  readonly path: string;
  private dirEnsured = false;

  constructor(opts: { path?: string } = {}) {
    this.path = opts.path ?? defaultUsagePath();
  }

  // Best-effort: usage logging must never break a real chat call, so every IO
  // failure here is swallowed. Losing a stats line is acceptable; failing the
  // user's request to record it is not.
  record(entry: UsageEntry): void {
    try {
      if (!this.dirEnsured) {
        mkdirSync(dirname(this.path), { recursive: true });
        this.dirEnsured = true;
      }
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
    } catch {
      // swallow — see method comment
    }
  }

  async query(filter?: UsageFilter): Promise<AggregatedUsage> {
    return aggregate(this.readEntries(), filter);
  }

  reset(): void {
    try {
      rmSync(this.path, { force: true });
    } catch {
      // swallow — nothing to reset if it never existed
    }
  }

  // Parses the JSONL file line by line, tolerating a malformed/truncated final
  // line (a process killed mid-append leaves a partial fragment) by skipping any
  // line that doesn't parse — a corrupt tail must never break reporting.
  private readEntries(): UsageEntry[] {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch {
      return [];
    }
    const out: UsageEntry[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as UsageEntry;
        if (parsed && typeof parsed.ts === "number" && typeof parsed.provider === "string") {
          out.push(parsed);
        }
      } catch {
        // skip malformed line
      }
    }
    return out;
  }
}
