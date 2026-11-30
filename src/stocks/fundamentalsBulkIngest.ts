import type pg from "pg";
import { getPool, getDatabaseUrl } from "../db/pool.js";
import { getFilingsFundamentals } from "../sec/financials/financialsService.js";
import { clearCompanyFactsCache } from "../sec/financials/companyFacts.js";
import { latestFinancialFilingMarkers } from "../sec/financials/discoverFilings.js";
import { downloadSecSubmissionsByTicker } from "../sec/submissions.js";
import { secThrottle } from "../sec/http.js";
import { loadSp500 } from "./sp500.js";

const TICKER_RE = /^[A-Z][A-Z0-9.\-^=]{0,14}$/;

export type FundamentalsIngestMode = "force" | "skip-existing" | "incremental";

export interface FundamentalsBulkIngestOptions {
  tickers: string[];
  /** Extra pause between tickers (ms) on top of SEC throttling inside the service. */
  delayMs?: number;
  /**
   * @deprecated Prefer `mode: "skip-existing"`. Kept for callers that still pass the flag.
   * Skip tickers that already have rows in sec_financial_period.
   */
  skipExisting?: boolean;
  /** Re-fetch even when ticker is already in the database. */
  force?: boolean;
  /**
   * Ingest policy:
   * - force: always re-fetch Company Facts
   * - skip-existing: never touch tickers that already have any periods
   * - incremental (default when neither force nor skipExisting): light submissions
   *   check; full ingest only if SEC has a newer 10-K/10-Q than we store
   */
  mode?: FundamentalsIngestMode;
  /** Max failure records kept in memory (counts are still accurate). */
  maxFailureRecords?: number;
  onProgress?: (event: FundamentalsBulkProgress) => void;
}

export interface FundamentalsBulkProgress {
  index: number;
  total: number;
  ticker: string;
  status: "skipped" | "ok" | "failed";
  reason?: string;
  quarterlyPeriods?: number;
  annualPeriods?: number;
  error?: string;
}

export interface FundamentalsBulkIngestResult {
  attempted: number;
  succeeded: number;
  skipped: number;
  failed: number;
  failures: Array<{ ticker: string; error: string }>;
}

export interface StoredFundamentalsFreshness {
  maxFiledDate: string | null;
  maxPeriodEnd: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeTickerList(tickers: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tickers) {
    const ticker = String(raw || "")
      .trim()
      .toUpperCase();
    if (!TICKER_RE.test(ticker) || seen.has(ticker)) continue;
    seen.add(ticker);
    out.push(ticker);
  }
  return out;
}

export function loadSp500Tickers(): string[] {
  return normalizeTickerList(loadSp500().stocks.map((s) => s.symbol));
}

/** All tickers in the local `stocks` table (SEC company_tickers import). */
export async function loadStocksTableTickers(pool: pg.Pool = getPool()): Promise<string[]> {
  const res = await pool.query<{ ticker: string }>(
    `SELECT UPPER(BTRIM(ticker)) AS ticker
     FROM stocks
     WHERE ticker IS NOT NULL AND BTRIM(ticker) <> ''
     ORDER BY ticker`
  );
  return normalizeTickerList(res.rows.map((r) => r.ticker));
}

export async function loadTickersWithStoredFundamentals(
  pool: pg.Pool = getPool()
): Promise<Set<string>> {
  const res = await pool.query<{ ticker: string }>(
    `SELECT DISTINCT UPPER(BTRIM(ticker)) AS ticker
     FROM sec_financial_period
     WHERE ticker IS NOT NULL AND BTRIM(ticker) <> ''`
  );
  return new Set(res.rows.map((r) => r.ticker));
}

/** Per-ticker max filed_date / period_end already in Postgres. */
export async function loadStoredFundamentalsFreshness(
  pool: pg.Pool = getPool()
): Promise<Map<string, StoredFundamentalsFreshness>> {
  const res = await pool.query<{
    ticker: string;
    max_filed: string | null;
    max_end: string | null;
  }>(
    `SELECT UPPER(BTRIM(ticker)) AS ticker,
            to_char(MAX(filed_date), 'YYYY-MM-DD') AS max_filed,
            to_char(MAX(period_end), 'YYYY-MM-DD') AS max_end
     FROM sec_financial_period
     WHERE ticker IS NOT NULL AND BTRIM(ticker) <> ''
     GROUP BY UPPER(BTRIM(ticker))`
  );
  const out = new Map<string, StoredFundamentalsFreshness>();
  for (const row of res.rows) {
    out.set(row.ticker, {
      maxFiledDate: row.max_filed ? String(row.max_filed).slice(0, 10) : null,
      maxPeriodEnd: row.max_end ? String(row.max_end).slice(0, 10) : null,
    });
  }
  return out;
}

/**
 * Tickers with a quarterly Q4 row missing diluted EPS or operating cash flow —
 * need a re-ingest so 10-K / 8-K enrichment and FY−YTD cash-flow fill can run.
 */
export async function loadTickersNeedingQ4PerShareBackfill(
  pool: pg.Pool = getPool()
): Promise<Set<string>> {
  const res = await pool.query<{ ticker: string }>(
    `SELECT DISTINCT UPPER(BTRIM(ticker)) AS ticker
     FROM sec_financial_period
     WHERE statement_scope = 'quarterly'
       AND fiscal_period = 'Q4'
       AND ticker IS NOT NULL AND BTRIM(ticker) <> ''
       AND (
         metrics->>'eps_diluted' IS NULL OR BTRIM(metrics->>'eps_diluted') = ''
         OR metrics->>'operating_cash_flow' IS NULL OR BTRIM(metrics->>'operating_cash_flow') = ''
       )`
  );
  return new Set(res.rows.map((r) => r.ticker));
}

export function resolveFundamentalsIngestMode(
  options: Pick<FundamentalsBulkIngestOptions, "force" | "skipExisting" | "mode">
): FundamentalsIngestMode {
  if (options.mode) return options.mode;
  if (options.force) return "force";
  if (options.skipExisting) return "skip-existing";
  return "incremental";
}

/**
 * True when SEC submissions show a newer financial filing than our DB snapshot.
 * Missing SEC markers → refresh (safer than silently skipping).
 */
export function needsFundamentalsRefresh(
  stored: StoredFundamentalsFreshness | undefined,
  sec: { maxFilingDate: string | null; maxReportDate: string | null }
): boolean {
  if (!stored?.maxFiledDate && !stored?.maxPeriodEnd) return true;
  if (!sec.maxFilingDate && !sec.maxReportDate) return true;
  if (sec.maxFilingDate && (!stored.maxFiledDate || sec.maxFilingDate > stored.maxFiledDate)) {
    return true;
  }
  if (sec.maxReportDate && (!stored.maxPeriodEnd || sec.maxReportDate > stored.maxPeriodEnd)) {
    return true;
  }
  return false;
}

export async function ingestFundamentalsForTickers(
  options: FundamentalsBulkIngestOptions
): Promise<FundamentalsBulkIngestResult> {
  getDatabaseUrl();

  const delayMs = Math.max(0, options.delayMs ?? 250);
  const mode = resolveFundamentalsIngestMode(options);
  const maxFailureRecords = Math.max(1, options.maxFailureRecords ?? 100);

  const tickers = normalizeTickerList(options.tickers);
  const existing =
    mode === "skip-existing" ? await loadTickersWithStoredFundamentals() : new Set<string>();
  const storedFreshness =
    mode === "incremental" ? await loadStoredFundamentalsFreshness() : new Map();
  const q4EpsBackfill =
    mode === "incremental" ? await loadTickersNeedingQ4PerShareBackfill() : new Set<string>();

  const result: FundamentalsBulkIngestResult = {
    attempted: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    failures: [],
  };

  const total = tickers.length;

  for (let i = 0; i < tickers.length; i++) {
    const ticker = tickers[i]!;

    if (mode === "skip-existing" && existing.has(ticker)) {
      result.skipped++;
      options.onProgress?.({
        index: i + 1,
        total,
        ticker,
        status: "skipped",
        reason: "already in DB",
      });
      continue;
    }

    if (mode === "incremental") {
      const stored = storedFreshness.get(ticker);
      const needsQ4EpsBackfill = q4EpsBackfill.has(ticker);
      try {
        await secThrottle();
        const submissions = await downloadSecSubmissionsByTicker({ ticker });
        const sec = latestFinancialFilingMarkers(submissions);
        if (!needsFundamentalsRefresh(stored, sec) && !needsQ4EpsBackfill) {
          result.skipped++;
          options.onProgress?.({
            index: i + 1,
            total,
            ticker,
            status: "skipped",
            reason: "up to date",
          });
          if (i < tickers.length - 1 && delayMs > 0) await sleep(Math.min(delayMs, 100));
          continue;
        }
      } catch {
        // Submissions probe failed — fall through to full ingest attempt.
      }
    }

    result.attempted++;

    try {
      const payload = await getFilingsFundamentals(ticker);
      result.succeeded++;
      options.onProgress?.({
        index: i + 1,
        total,
        ticker,
        status: "ok",
        quarterlyPeriods: payload.quarterly.length,
        annualPeriods: payload.annual.length,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result.failed++;
      if (result.failures.length < maxFailureRecords) {
        result.failures.push({ ticker, error });
      }
      options.onProgress?.({
        index: i + 1,
        total,
        ticker,
        status: "failed",
        error,
      });
    } finally {
      // Company Facts payloads are large; drop cached JSON so bulk runs stay bounded.
      clearCompanyFactsCache();
    }

    if (i < tickers.length - 1 && delayMs > 0) {
      await sleep(delayMs);
    }
  }

  return result;
}
