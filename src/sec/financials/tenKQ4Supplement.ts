import { enrichPeriodRows } from "./derivedMetrics.js";
import { extractQuarterMetricsFromEarningsHtml } from "./earningsExhibitParse.js";
import { hasItem202 } from "./periodUtils.js";
import { comparePeriodRows } from "./periodRows.js";
import {
  fetchEdgarDocument,
  fetchEdgarFilingIndex,
  normalizeIndexItems,
  type EdgarFilingRef,
} from "./sixK/edgarFetch.js";
import { extractFilingFinancialPeriod } from "./sixK/extractSixKFinancials.js";
import { rankSixKFinancialExhibits } from "./sixK/findFinancialExhibit.js";
import type { FinancialMetricKey, FinancialPeriodRow, SecFinancialFilingRow } from "./types.js";

/** Metrics that Company Facts rarely expose as a standalone Q4 (need 10-K XBRL). */
const TENK_Q4_PREFER_KEYS = new Set<FinancialMetricKey>([
  "eps_basic",
  "eps_diluted",
  "weighted_average_diluted_shares",
  "interest_expense",
]);

export function isUsTenKFiling(filing: SecFinancialFilingRow): boolean {
  const form = String(filing.form || "").toUpperCase();
  return form === "10-K" || form === "10-K/A";
}

export function rankTenKFilingsForQ4(
  filings: SecFinancialFilingRow[]
): SecFinancialFilingRow[] {
  return [...filings].filter(isUsTenKFiling).sort((a, b) => {
    const aReport = a.reportDate?.slice(0, 10) ?? "";
    const bReport = b.reportDate?.slice(0, 10) ?? "";
    if (aReport !== bReport) return bReport.localeCompare(aReport);
    return String(b.filingDate ?? "").localeCompare(String(a.filingDate ?? ""));
  });
}

/**
 * True when we have (or need) a Q4 that is missing per-share / similar fields
 * that live in the 10-K "three months ended" column.
 */
export function shouldEnrichQ4FromTenK(
  quarterly: FinancialPeriodRow[],
  tenKFilings: SecFinancialFilingRow[],
  eightKFilings: SecFinancialFilingRow[] = []
): boolean {
  const hasSource =
    rankTenKFilingsForQ4(tenKFilings).length > 0 ||
    rankEarningsEightKFilings(eightKFilings).length > 0;
  if (!hasSource) return false;
  const q4 = quarterly.find((row) => row.fp === "Q4");
  if (!q4) {
    // Synthesize path may still add Q4; enrich after buildFinancialsFromPeriods.
    return quarterly.some((row) => row.fp === "Q3");
  }
  return q4StillNeedsPerShare(q4);
}

/**
 * Merge 10-K three-months-ended XBRL into a synthesized (or sparse) Q4 row.
 * Prefer filing values for EPS/shares; fill other gaps without clobbering solid totals.
 */
export function mergeTenKQuarterIntoQ4(
  q4: FinancialPeriodRow,
  fromFiling: FinancialPeriodRow
): FinancialPeriodRow {
  const metrics: FinancialPeriodRow["metrics"] = { ...q4.metrics };
  const metricSources: FinancialPeriodRow["metricSources"] = { ...q4.metricSources };

  for (const [rawKey, value] of Object.entries(fromFiling.metrics)) {
    const key = rawKey as FinancialMetricKey;
    if (value == null || !Number.isFinite(value)) continue;
    const missing = metrics[key] == null;
    const prefer = TENK_Q4_PREFER_KEYS.has(key);
    if (!missing && !prefer) continue;
    metrics[key] = value;
    metricSources[key] = fromFiling.metricSources[key] ?? metricSources[key];
  }

  const reason = q4.inclusionReason?.includes("10-K XBRL")
    ? q4.inclusionReason
    : `${q4.inclusionReason || "Q4"}; + ${fromFiling.inclusionReason || "10-K XBRL"}`;

  return {
    ...q4,
    metrics,
    metricSources,
    accessionNumber: q4.accessionNumber || fromFiling.accessionNumber,
    filed: q4.filed || fromFiling.filed,
    form: q4.form || fromFiling.form,
    inclusionReason: reason,
  };
}

export interface EnrichQ4FromTenKOptions {
  maxFilings?: number;
  annualRows?: FinancialPeriodRow[];
  /** Earnings 8-K filings (Item 2.02) — used when 10-K XBRL lacks a Q4 duration context. */
  eightKFilings?: SecFinancialFilingRow[];
}

function q4StillNeedsPerShare(row: FinancialPeriodRow | undefined): boolean {
  if (!row) return true;
  return (
    row.metrics.eps_diluted == null ||
    row.metrics.eps_basic == null ||
    row.metrics.weighted_average_diluted_shares == null
  );
}

function metricsRowFromExhibit(
  filing: SecFinancialFilingRow,
  documentName: string,
  metrics: Partial<Record<FinancialMetricKey, number>>,
  periodEnd: string | null
): FinancialPeriodRow {
  const filed = filing.filingDate?.slice(0, 10) ?? null;
  const metricSources: FinancialPeriodRow["metricSources"] = {};
  for (const key of Object.keys(metrics) as FinancialMetricKey[]) {
    metricSources[key] = {
      gaapTag: `${key} (earnings exhibit)`,
      namespace: "8k-html",
      accn: filing.accessionNumber,
      filed,
      form: filing.form,
    };
  }
  return {
    end: periodEnd || filed || "",
    filed,
    form: filing.form,
    fp: "Q4",
    fy: periodEnd ? Number(periodEnd.slice(0, 4)) || null : null,
    accessionNumber: filing.accessionNumber,
    metrics,
    metricDetails: {},
    metricSources,
    derived: {},
    inclusionReason: `8-K earnings exhibit (${documentName})`,
  };
}

export function rankEarningsEightKFilings(
  filings: SecFinancialFilingRow[]
): SecFinancialFilingRow[] {
  return [...filings]
    .filter((f) => {
      const form = String(f.form || "").toUpperCase();
      return (form === "8-K" || form === "8-K/A") && hasItem202(f.items);
    })
    .sort((a, b) => String(b.filingDate ?? "").localeCompare(String(a.filingDate ?? "")));
}

async function enrichQ4FromEarningsEightK(
  filerCik: number | string,
  eightKFilings: SecFinancialFilingRow[],
  working: FinancialPeriodRow[],
  q4Index: number,
  options: EnrichQ4FromTenKOptions
): Promise<{ working: FinancialPeriodRow[]; q4Index: number }> {
  const ranked = rankEarningsEightKFilings(eightKFilings);
  if (!ranked.length) return { working, q4Index };

  for (const filing of ranked.slice(0, 2)) {
    try {
      const ref: EdgarFilingRef = { filerCik, accessionNumber: filing.accessionNumber };
      const index = await fetchEdgarFilingIndex(ref);
      const items = normalizeIndexItems(index.directory?.item);
      const exhibits = rankSixKFinancialExhibits(items).filter((ex) =>
        /ex99|ex-99|exhibit\s*99|earnings|q[1-4]/i.test(
          `${ex.documentName} ${ex.description}`
        )
      );
      const candidates = exhibits.length
        ? exhibits
        : rankSixKFinancialExhibits(items).slice(0, 2);

      for (const exhibit of candidates.slice(0, 3)) {
        const html = await fetchEdgarDocument(ref, exhibit.documentName);
        if (html.includes("ix:nonFraction") || html.includes("contextRef")) continue;
        const parsed = extractQuarterMetricsFromEarningsHtml(html);
        if (!parsed || (parsed.eps_diluted == null && parsed.eps_basic == null)) continue;

        const periodEnd =
          (q4Index >= 0 ? working[q4Index]?.end : null)?.slice(0, 10) ||
          filing.reportDate?.slice(0, 10) ||
          null;
        const extracted = metricsRowFromExhibit(
          filing,
          exhibit.documentName,
          parsed,
          periodEnd
        );

        if (q4Index < 0) {
          const [enriched] = enrichPeriodRows([extracted], "quarterly", {
            annual: options.annualRows ?? [],
            quarterly: working,
          });
          working = [...working, enriched ?? extracted].sort(comparePeriodRows);
          q4Index = working.findIndex((row) => row.fp === "Q4");
          return { working, q4Index };
        }

        const existing = working[q4Index]!;
        const merged = mergeTenKQuarterIntoQ4(existing, extracted);
        const [enriched] = enrichPeriodRows([merged], "quarterly", {
          annual: options.annualRows ?? [],
          quarterly: working.map((row, i) => (i === q4Index ? merged : row)),
        });
        working[q4Index] = enriched ?? merged;
        return { working, q4Index };
      }
    } catch {
      // Non-fatal
    }
  }
  return { working, q4Index };
}

/**
 * Fill Q4 EPS / diluted shares from:
 * 1) 10-K XBRL "three months ended" context when present
 * 2) else earnings 8-K Item 2.02 HTML exhibit (Apple and similar)
 */
export async function enrichQuarterlyQ4FromTenK(
  filerCik: number | string,
  tenKFilings: SecFinancialFilingRow[],
  quarterly: FinancialPeriodRow[],
  options: EnrichQ4FromTenKOptions = {}
): Promise<FinancialPeriodRow[]> {
  const ranked = rankTenKFilingsForQ4(tenKFilings);
  let q4Index = quarterly.findIndex((row) => row.fp === "Q4");
  let working = [...quarterly];

  const maxFilings = Math.min(3, Math.max(1, options.maxFilings ?? 2));
  for (const filing of ranked.slice(0, maxFilings)) {
    if (!q4StillNeedsPerShare(q4Index >= 0 ? working[q4Index] : undefined)) break;
    try {
      const preferred =
        (q4Index >= 0 ? working[q4Index]?.end : null)?.slice(0, 10) ||
        filing.reportDate?.slice(0, 10) ||
        null;
      const result = await extractFilingFinancialPeriod(filerCik, filing, {
        preferredPeriodEnd: preferred,
      });
      // Reject FY contexts — Apple 10-K XBRL often only tags annual EPS.
      if (!result || result.row.fp !== "Q4") continue;
      const extracted = result.row;
      const end = extracted.end?.slice(0, 10);
      if (!end) continue;

      if (q4Index < 0) {
        const [enriched] = enrichPeriodRows([extracted], "quarterly", {
          annual: options.annualRows ?? [],
          quarterly: working,
        });
        working = [...working, enriched ?? extracted].sort(comparePeriodRows);
        q4Index = working.findIndex((row) => row.fp === "Q4");
        break;
      }

      const existing = working[q4Index]!;
      if (existing.end && existing.end.slice(0, 10) !== end) continue;
      const merged = mergeTenKQuarterIntoQ4(existing, extracted);
      const [enriched] = enrichPeriodRows([merged], "quarterly", {
        annual: options.annualRows ?? [],
        quarterly: working.map((row, i) => (i === q4Index ? merged : row)),
      });
      working[q4Index] = enriched ?? merged;
      break;
    } catch {
      // Non-fatal — try earnings 8-K next.
    }
  }

  if (q4StillNeedsPerShare(q4Index >= 0 ? working[q4Index] : undefined)) {
    const fromEightK = await enrichQ4FromEarningsEightK(
      filerCik,
      options.eightKFilings ?? [],
      working,
      q4Index,
      options
    );
    working = fromEightK.working;
    q4Index = fromEightK.q4Index;
  }

  return working.sort(comparePeriodRows);
}
