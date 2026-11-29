import { isYtdDurationBucket, type DurationBucket } from "./periodUtils.js";
import type {
  FinancialMetricKey,
  FinancialPeriodRow,
  MetricSourceRef,
  MetricValueDetail,
} from "./types.js";

export type ReturnPeriodBasis = "ttm" | "fy" | "quarter";

export interface BalanceSheetPointProvenance {
  end: string;
  value: number;
  fp: string | null;
  fy: number | null;
  source?: MetricSourceRef | null;
}

export interface IncomeQuarterProvenance {
  end: string;
  fp: string | null;
  fy: number | null;
  netIncome: number;
  revenue?: number | null;
  source?: MetricSourceRef | null;
}

export interface ReturnMetricProvenance {
  basis: ReturnPeriodBasis;
  /** Display fragment, e.g. "TTM", "FY", "Q3". */
  periodLabel: string;
  value: number;
  numerator: number;
  denominator: number;
  incomeQuarters?: IncomeQuarterProvenance[];
  beginningBalance?: BalanceSheetPointProvenance | null;
  endingBalance?: BalanceSheetPointProvenance | null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function marginPct(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return null;
  }
  return Math.round((numerator / denominator) * 1000) / 10;
}

function ratio(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return null;
  }
  return Math.round((numerator / denominator) * 100) / 100;
}

function hasFinite(metrics: FinancialPeriodRow["metrics"], key: FinancialMetricKey): boolean {
  const v = metrics[key];
  return v != null && Number.isFinite(v);
}

/** Quarterly rows only, oldest → newest by period end. */
export function chronologicalQuarterRows(rows: FinancialPeriodRow[]): FinancialPeriodRow[] {
  return rows
    .filter((r) => r.fp && r.fp !== "FY" && r.end)
    .sort((a, b) => {
      const endCmp = String(a.end).localeCompare(String(b.end));
      if (endCmp !== 0) return endCmp;
      return (a.fy ?? 0) - (b.fy ?? 0);
    });
}

/** Income-statement totals that can be recovered as FY − Q1 − Q2 − Q3. */
const Q4_FLOW_METRICS: FinancialMetricKey[] = [
  "revenue",
  "gross_profit",
  "operating_income",
  "net_income",
  "research_and_development_expense",
  "selling_general_administrative_expense",
  "income_tax_expense",
  "interest_expense",
];

/** Cash-flow totals — usually FY − 9M YTD (Q3), else FY − Q1 − Q2 − Q3. */
const Q4_CASH_FLOW_METRICS: FinancialMetricKey[] = [
  "operating_cash_flow",
  "investing_cash_flow",
  "financing_cash_flow",
  "capital_expenditures",
  "dividends_paid",
  "share_repurchases",
];

/** Year-end balance-sheet amounts carry onto synthesized Q4 (same as-of date as FY). */
const Q4_INSTANT_METRICS: FinancialMetricKey[] = [
  "total_assets",
  "total_liabilities",
  "shareholder_equity",
  "cash_and_equivalents",
  "current_assets",
  "current_liabilities",
  "long_term_debt",
  "current_debt",
  "debt",
  "inventory",
  "accounts_receivable",
  "property_plant_equipment",
  "goodwill",
  "shares_outstanding",
  "commercial_paper",
];

function subtractFlowMetric(
  key: FinancialMetricKey,
  fyRow: FinancialPeriodRow,
  q1: FinancialPeriodRow,
  q2: FinancialPeriodRow,
  q3: FinancialPeriodRow
): number | null {
  if (
    !hasFinite(fyRow.metrics, key) ||
    !hasFinite(q1.metrics, key) ||
    !hasFinite(q2.metrics, key) ||
    !hasFinite(q3.metrics, key)
  ) {
    return null;
  }
  return round2(
    (fyRow.metrics[key] as number) -
      (q1.metrics[key] as number) -
      (q2.metrics[key] as number) -
      (q3.metrics[key] as number)
  );
}

function cashFlowReportedOrMetric(
  row: FinancialPeriodRow,
  key: FinancialMetricKey
): { value: number; bucket: DurationBucket | null } | null {
  const detail = row.metricDetails[key];
  if (
    detail &&
    isYtdDurationBucket(detail.durationBucket) &&
    detail.reportedValue != null &&
    Number.isFinite(detail.reportedValue)
  ) {
    return { value: detail.reportedValue, bucket: detail.durationBucket ?? null };
  }
  if (!hasFinite(row.metrics, key)) return null;
  return {
    value: row.metrics[key] as number,
    bucket: (detail?.durationBucket as DurationBucket | null) ?? null,
  };
}

/**
 * Derive Q4 cash-flow as FY − 9M YTD when Q3 is nine-month cumulative (Apple-style),
 * otherwise FY − Q1 − Q2 − Q3 when all three look like standalone quarters.
 */
function subtractCashFlowMetric(
  key: FinancialMetricKey,
  fyRow: FinancialPeriodRow,
  q1: FinancialPeriodRow,
  q2: FinancialPeriodRow,
  q3: FinancialPeriodRow
): number | null {
  if (!hasFinite(fyRow.metrics, key)) return null;
  const fyVal = fyRow.metrics[key] as number;
  const q3cf = cashFlowReportedOrMetric(q3, key);
  if (q3cf && q3cf.bucket === "nine_m_ytd") {
    return round2(fyVal - q3cf.value);
  }
  const q2cf = cashFlowReportedOrMetric(q2, key);
  if (q2cf && q2cf.bucket === "h1_ytd" && q3cf && !isYtdDurationBucket(q3cf.bucket)) {
    return round2(fyVal - q2cf.value - q3cf.value);
  }
  const a = cashFlowReportedOrMetric(q1, key);
  const b = cashFlowReportedOrMetric(q2, key);
  const c = cashFlowReportedOrMetric(q3, key);
  if (!a || !b || !c) return null;
  if (
    isYtdDurationBucket(a.bucket) ||
    isYtdDurationBucket(b.bucket) ||
    isYtdDurationBucket(c.bucket)
  ) {
    return null;
  }
  return round2(fyVal - a.value - b.value - c.value);
}

function attachSynthesizedMetric(
  metrics: Partial<Record<FinancialMetricKey, number>>,
  metricSources: FinancialPeriodRow["metricSources"],
  metricDetails: Partial<Record<FinancialMetricKey, MetricValueDetail>>,
  key: FinancialMetricKey,
  value: number,
  fyRow: FinancialPeriodRow,
  note: string
): void {
  metrics[key] = value;
  const src = fyRow.metricSources[key];
  metricSources[key] = src
    ? { ...src, gaapTag: `${src.gaapTag} (${note})` }
    : {
        gaapTag: `${key} (${note})`,
        namespace: "us-gaap",
        accn: fyRow.accessionNumber,
        filed: fyRow.filed,
        form: fyRow.form,
      };
  metricDetails[key] = {
    reportedValue: value,
    normalizedQuarterValue: value,
    durationDays: null,
    durationBucket: "quarter",
    derivedStandalone: true,
  };
}

/**
 * Many issuers file only Q1–Q3 as 10-Q; Q4 is implied by the 10-K.
 * Synthesize Q4 income = FY − (Q1+Q2+Q3), cash flow = FY − 9M YTD (or Q1+Q2+Q3),
 * with FY balance-sheet amounts. If a Q4 row already exists, still emit metrics
 * so callers can fill gaps (e.g. cash flow after an EPS-only enrich).
 */
export function synthesizeQ4FromAnnual(
  quarterly: FinancialPeriodRow[],
  annual: FinancialPeriodRow[]
): FinancialPeriodRow[] {
  const out: FinancialPeriodRow[] = [];
  for (const fyRow of annual) {
    if (fyRow.fp !== "FY" || fyRow.fy == null || !fyRow.end) continue;
    if (!hasFinite(fyRow.metrics, "net_income") && !hasFinite(fyRow.metrics, "revenue")) continue;
    const fy = fyRow.fy;
    const q1 = quarterly.find(
      (r) =>
        r.fy === fy &&
        r.fp === "Q1" &&
        (hasFinite(r.metrics, "net_income") || hasFinite(r.metrics, "revenue"))
    );
    const q2 = quarterly.find(
      (r) =>
        r.fy === fy &&
        r.fp === "Q2" &&
        (hasFinite(r.metrics, "net_income") || hasFinite(r.metrics, "revenue"))
    );
    const q3 = quarterly.find(
      (r) =>
        r.fy === fy &&
        r.fp === "Q3" &&
        (hasFinite(r.metrics, "net_income") || hasFinite(r.metrics, "revenue"))
    );
    if (!q1 || !q2 || !q3) continue;

    const metrics: Partial<Record<FinancialMetricKey, number>> = {};
    const metricSources: FinancialPeriodRow["metricSources"] = {};
    const metricDetails: Partial<Record<FinancialMetricKey, MetricValueDetail>> = {};

    for (const key of Q4_FLOW_METRICS) {
      const value = subtractFlowMetric(key, fyRow, q1, q2, q3);
      if (value == null) continue;
      attachSynthesizedMetric(metrics, metricSources, metricDetails, key, value, fyRow, "Q4=FY−Q1−Q2−Q3");
    }

    for (const key of Q4_CASH_FLOW_METRICS) {
      const value = subtractCashFlowMetric(key, fyRow, q1, q2, q3);
      if (value == null) continue;
      attachSynthesizedMetric(metrics, metricSources, metricDetails, key, value, fyRow, "Q4=FY−YTD");
    }

    if (
      metrics.net_income == null &&
      metrics.revenue == null &&
      metrics.operating_cash_flow == null
    ) {
      continue;
    }

    for (const key of Q4_INSTANT_METRICS) {
      if (!hasFinite(fyRow.metrics, key)) continue;
      metrics[key] = fyRow.metrics[key] as number;
      metricSources[key] = fyRow.metricSources[key];
    }

    out.push({
      end: fyRow.end,
      filed: fyRow.filed,
      form: fyRow.form ?? "10-K",
      fp: "Q4",
      fy,
      accessionNumber: fyRow.accessionNumber,
      metrics,
      metricDetails,
      metricSources,
      derived: {},
      inclusionReason: "synthesized Q4 from annual FY minus Q1–Q3",
    });
  }
  return out;
}

/** Insert synthesized Q4 rows, or fill missing metrics on an existing Q4. */
export function mergeSynthesizedQ4Rows(
  quarterly: FinancialPeriodRow[],
  synthesized: FinancialPeriodRow[]
): FinancialPeriodRow[] {
  if (!synthesized.length) return quarterly;
  const out = [...quarterly];
  for (const syn of synthesized) {
    const idx = out.findIndex((r) => r.fy === syn.fy && r.fp === "Q4");
    if (idx < 0) {
      out.push(syn);
      continue;
    }
    const existing = out[idx]!;
    const metrics = { ...existing.metrics };
    const metricSources = { ...existing.metricSources };
    const metricDetails = { ...existing.metricDetails };
    for (const [rawKey, value] of Object.entries(syn.metrics)) {
      const key = rawKey as FinancialMetricKey;
      if (value == null || !Number.isFinite(value)) continue;
      if (metrics[key] != null) continue;
      metrics[key] = value;
      metricSources[key] = syn.metricSources[key];
      if (syn.metricDetails[key]) metricDetails[key] = syn.metricDetails[key];
    }
    out[idx] = {
      ...existing,
      metrics,
      metricSources,
      metricDetails,
      inclusionReason: existing.inclusionReason?.includes("synthesized Q4")
        ? existing.inclusionReason
        : `${existing.inclusionReason || "Q4"}; + synthesized cash flow/income gaps`,
    };
  }
  return out;
}

export function buildQuarterSeriesForReturns(
  quarterly: FinancialPeriodRow[],
  annual: FinancialPeriodRow[]
): FinancialPeriodRow[] {
  return chronologicalQuarterRows(
    mergeSynthesizedQ4Rows(quarterly, synthesizeQ4FromAnnual(quarterly, annual))
  );
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

/** Adjacent fiscal quarters are typically ~90 days apart. */
export function areContiguousQuarterEnds(ends: string[]): boolean {
  for (let i = 1; i < ends.length; i++) {
    const days = daysBetween(ends[i - 1]!, ends[i]!);
    if (days < 60 || days > 120) return false;
  }
  return true;
}

function findRowIndex(ordered: FinancialPeriodRow[], row: FinancialPeriodRow): number {
  for (let i = ordered.length - 1; i >= 0; i--) {
    const r = ordered[i]!;
    if (r.end === row.end && r.fp === row.fp && (r.fy == null || row.fy == null || r.fy === row.fy)) {
      return i;
    }
  }
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (ordered[i]!.end === row.end) return i;
  }
  return -1;
}

function balancePoint(
  row: FinancialPeriodRow,
  key: "shareholder_equity" | "total_assets"
): BalanceSheetPointProvenance | null {
  const value = row.metrics[key];
  if (value == null || !Number.isFinite(value) || !row.end) return null;
  return {
    end: row.end,
    value,
    fp: row.fp,
    fy: row.fy,
    source: row.metricSources[key] ?? null,
  };
}

/**
 * Select the latest four quarters ending at `current` that have net income.
 * Uses actual fiscal period ends (works across non-calendar fiscal years).
 * Requires approximately contiguous quarter-ends (~60–120 days apart).
 */
export function selectTtmIncomeQuarters(
  orderedQuarters: FinancialPeriodRow[],
  current: FinancialPeriodRow
): FinancialPeriodRow[] | null {
  const withNi = orderedQuarters.filter((r) => hasFinite(r.metrics, "net_income"));
  const idx = findRowIndex(withNi, current);
  if (idx < 3) return null;
  const slice = withNi.slice(idx - 3, idx + 1);
  if (slice.length !== 4) return null;
  const ends = slice.map((r) => r.end);
  if (!areContiguousQuarterEnds(ends)) return null;
  return slice;
}

function beginningBalanceBefore(
  orderedQuarters: FinancialPeriodRow[],
  firstTtmQuarter: FinancialPeriodRow,
  key: "shareholder_equity" | "total_assets"
): BalanceSheetPointProvenance | null {
  const prior = [...orderedQuarters]
    .filter((r) => r.end < firstTtmQuarter.end && hasFinite(r.metrics, key))
    .sort((a, b) => String(a.end).localeCompare(String(b.end)));
  const row = prior[prior.length - 1];
  return row ? balancePoint(row, key) : null;
}

function incomeProvenance(row: FinancialPeriodRow): IncomeQuarterProvenance | null {
  const ni = row.metrics.net_income;
  if (ni == null || !Number.isFinite(ni) || !row.end) return null;
  return {
    end: row.end,
    fp: row.fp,
    fy: row.fy,
    netIncome: ni,
    revenue: row.metrics.revenue ?? null,
    source: row.metricSources.net_income ?? null,
  };
}

function average(a: number, b: number): number {
  return (a + b) / 2;
}

export function computeTtmRoe(
  orderedQuarters: FinancialPeriodRow[],
  current: FinancialPeriodRow
): ReturnMetricProvenance | null {
  const ttmQuarters = selectTtmIncomeQuarters(orderedQuarters, current);
  if (!ttmQuarters) return null;
  const ending = balancePoint(current, "shareholder_equity");
  if (!ending) return null;
  const beginning = beginningBalanceBefore(orderedQuarters, ttmQuarters[0]!, "shareholder_equity");
  if (!beginning) return null;

  const incomeQuarters = ttmQuarters.map(incomeProvenance).filter(Boolean) as IncomeQuarterProvenance[];
  if (incomeQuarters.length !== 4) return null;
  const ttmNi = round2(incomeQuarters.reduce((s, q) => s + q.netIncome, 0));
  const denom = average(beginning.value, ending.value);
  const value = marginPct(ttmNi, denom);
  if (value == null) return null;
  return {
    basis: "ttm",
    periodLabel: "TTM",
    value,
    numerator: ttmNi,
    denominator: round2(denom),
    incomeQuarters,
    beginningBalance: beginning,
    endingBalance: ending,
  };
}

export function computeTtmRoa(
  orderedQuarters: FinancialPeriodRow[],
  current: FinancialPeriodRow
): ReturnMetricProvenance | null {
  const ttmQuarters = selectTtmIncomeQuarters(orderedQuarters, current);
  if (!ttmQuarters) return null;
  const ending = balancePoint(current, "total_assets");
  if (!ending) return null;
  const beginning = beginningBalanceBefore(orderedQuarters, ttmQuarters[0]!, "total_assets");
  if (!beginning) return null;

  const incomeQuarters = ttmQuarters.map(incomeProvenance).filter(Boolean) as IncomeQuarterProvenance[];
  if (incomeQuarters.length !== 4) return null;
  const ttmNi = round2(incomeQuarters.reduce((s, q) => s + q.netIncome, 0));
  const denom = average(beginning.value, ending.value);
  const value = marginPct(ttmNi, denom);
  if (value == null) return null;
  return {
    basis: "ttm",
    periodLabel: "TTM",
    value,
    numerator: ttmNi,
    denominator: round2(denom),
    incomeQuarters,
    beginningBalance: beginning,
    endingBalance: ending,
  };
}

export function computeTtmAssetTurnover(
  orderedQuarters: FinancialPeriodRow[],
  current: FinancialPeriodRow
): ReturnMetricProvenance | null {
  const ttmQuarters = selectTtmIncomeQuarters(orderedQuarters, current);
  if (!ttmQuarters) return null;
  // Need revenue on all four quarters
  if (!ttmQuarters.every((r) => hasFinite(r.metrics, "revenue"))) return null;
  const ending = balancePoint(current, "total_assets");
  if (!ending) return null;
  const beginning = beginningBalanceBefore(orderedQuarters, ttmQuarters[0]!, "total_assets");
  if (!beginning) return null;

  const incomeQuarters = ttmQuarters.map(incomeProvenance).filter(Boolean) as IncomeQuarterProvenance[];
  const ttmRev = round2(ttmQuarters.reduce((s, r) => s + (r.metrics.revenue ?? 0), 0));
  const denom = average(beginning.value, ending.value);
  const value = ratio(ttmRev, denom);
  if (value == null) return null;
  return {
    basis: "ttm",
    periodLabel: "TTM",
    value,
    numerator: ttmRev,
    denominator: round2(denom),
    incomeQuarters,
    beginningBalance: beginning,
    endingBalance: ending,
  };
}

export function computeAnnualRoe(
  row: FinancialPeriodRow,
  annualRows: FinancialPeriodRow[]
): ReturnMetricProvenance | null {
  const ni = row.metrics.net_income;
  const ending = balancePoint(row, "shareholder_equity");
  if (ni == null || !Number.isFinite(ni) || !ending) return null;
  const prior =
    row.fy != null
      ? annualRows.find(
          (r) => r.fp === "FY" && r.fy === row.fy! - 1 && hasFinite(r.metrics, "shareholder_equity")
        )
      : null;
  const beginning = prior ? balancePoint(prior, "shareholder_equity") : null;
  const denom = beginning ? average(beginning.value, ending.value) : ending.value;
  const value = marginPct(ni, denom);
  if (value == null) return null;
  return {
    basis: "fy",
    periodLabel: "FY",
    value,
    numerator: ni,
    denominator: round2(denom),
    beginningBalance: beginning,
    endingBalance: ending,
  };
}

export function computeAnnualRoa(
  row: FinancialPeriodRow,
  annualRows: FinancialPeriodRow[]
): ReturnMetricProvenance | null {
  const ni = row.metrics.net_income;
  const ending = balancePoint(row, "total_assets");
  if (ni == null || !Number.isFinite(ni) || !ending) return null;
  const prior =
    row.fy != null
      ? annualRows.find(
          (r) => r.fp === "FY" && r.fy === row.fy! - 1 && hasFinite(r.metrics, "total_assets")
        )
      : null;
  const beginning = prior ? balancePoint(prior, "total_assets") : null;
  const denom = beginning ? average(beginning.value, ending.value) : ending.value;
  const value = marginPct(ni, denom);
  if (value == null) return null;
  return {
    basis: "fy",
    periodLabel: "FY",
    value,
    numerator: ni,
    denominator: round2(denom),
    beginningBalance: beginning,
    endingBalance: ending,
  };
}

export function computeAnnualAssetTurnover(
  row: FinancialPeriodRow,
  annualRows: FinancialPeriodRow[]
): ReturnMetricProvenance | null {
  const rev = row.metrics.revenue;
  const ending = balancePoint(row, "total_assets");
  if (rev == null || !Number.isFinite(rev) || !ending) return null;
  const prior =
    row.fy != null
      ? annualRows.find(
          (r) => r.fp === "FY" && r.fy === row.fy! - 1 && hasFinite(r.metrics, "total_assets")
        )
      : null;
  const beginning = prior ? balancePoint(prior, "total_assets") : null;
  const denom = beginning ? average(beginning.value, ending.value) : ending.value;
  const value = ratio(rev, denom);
  if (value == null) return null;
  return {
    basis: "fy",
    periodLabel: "FY",
    value,
    numerator: rev,
    denominator: round2(denom),
    beginningBalance: beginning,
    endingBalance: ending,
  };
}

/** Explicit single-quarter fallback — never unlabeled. */
export function computeQuarterRoe(row: FinancialPeriodRow): ReturnMetricProvenance | null {
  const ni = row.metrics.net_income;
  const eq = row.metrics.shareholder_equity;
  if (ni == null || eq == null || !Number.isFinite(ni) || !Number.isFinite(eq)) return null;
  const value = marginPct(ni, eq);
  if (value == null) return null;
  return {
    basis: "quarter",
    periodLabel: row.fp && row.fp !== "FY" ? row.fp : "Quarter",
    value,
    numerator: ni,
    denominator: eq,
    endingBalance: balancePoint(row, "shareholder_equity"),
  };
}

export function computeQuarterRoa(row: FinancialPeriodRow): ReturnMetricProvenance | null {
  const ni = row.metrics.net_income;
  const assets = row.metrics.total_assets;
  if (ni == null || assets == null || !Number.isFinite(ni) || !Number.isFinite(assets)) return null;
  const value = marginPct(ni, assets);
  if (value == null) return null;
  return {
    basis: "quarter",
    periodLabel: row.fp && row.fp !== "FY" ? row.fp : "Quarter",
    value,
    numerator: ni,
    denominator: assets,
    endingBalance: balancePoint(row, "total_assets"),
  };
}

export function computeQuarterAssetTurnover(row: FinancialPeriodRow): ReturnMetricProvenance | null {
  const rev = row.metrics.revenue;
  const assets = row.metrics.total_assets;
  if (rev == null || assets == null || !Number.isFinite(rev) || !Number.isFinite(assets)) return null;
  const value = ratio(rev, assets);
  if (value == null) return null;
  return {
    basis: "quarter",
    periodLabel: row.fp && row.fp !== "FY" ? row.fp : "Quarter",
    value,
    numerator: rev,
    denominator: assets,
    endingBalance: balancePoint(row, "total_assets"),
  };
}

export interface RowReturnMetrics {
  roe: ReturnMetricProvenance | null;
  roa: ReturnMetricProvenance | null;
  asset_turnover: ReturnMetricProvenance | null;
}

/**
 * Resolve ROE / ROA / asset turnover with explicit period basis.
 * Prefer TTM (quarterly history) → FY → labeled single quarter.
 */
export function resolveReturnMetricsForRow(
  row: FinancialPeriodRow,
  allQuarterly: FinancialPeriodRow[],
  allAnnual: FinancialPeriodRow[],
  scope: "annual" | "quarterly"
): RowReturnMetrics {
  if (scope === "annual" || row.fp === "FY") {
    return {
      roe: computeAnnualRoe(row, allAnnual),
      roa: computeAnnualRoa(row, allAnnual),
      asset_turnover: computeAnnualAssetTurnover(row, allAnnual),
    };
  }

  const ordered = buildQuarterSeriesForReturns(allQuarterly, allAnnual);

  const fyIncomeRow =
    row.fy != null
      ? allAnnual.find((a) => a.fy === row.fy && a.fp === "FY" && hasFinite(a.metrics, "net_income"))
      : null;
  const fyRevenueRow =
    row.fy != null
      ? allAnnual.find((a) => a.fy === row.fy && a.fp === "FY" && hasFinite(a.metrics, "revenue"))
      : null;

  return {
    roe:
      computeTtmRoe(ordered, row) ??
      (fyIncomeRow ? computeAnnualRoe(fyIncomeRow, allAnnual) : null) ??
      computeQuarterRoe(row),
    roa:
      computeTtmRoa(ordered, row) ??
      (fyIncomeRow ? computeAnnualRoa(fyIncomeRow, allAnnual) : null) ??
      computeQuarterRoa(row),
    asset_turnover:
      computeTtmAssetTurnover(ordered, row) ??
      (fyRevenueRow ? computeAnnualAssetTurnover(fyRevenueRow, allAnnual) : null) ??
      computeQuarterAssetTurnover(row),
  };
}
