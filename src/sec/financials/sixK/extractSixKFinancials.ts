import { enrichPeriodRows } from "../derivedMetrics.js";
import {
  classifyDuration,
  durationDays,
  is10KForm,
  is10QForm,
  normalizeFiscalPeriod,
  type NormalizedFiscalPeriod,
} from "../periodUtils.js";
import type { FinancialPeriodRow, SecFinancialFilingRow } from "../types.js";
import {
  fetchEdgarDocument,
  fetchEdgarFilingIndex,
  normalizeIndexItems,
  type EdgarFilingRef,
} from "./edgarFetch.js";
import {
  filingHasFinancialXbrl,
  pickBestSixKFinancialExhibit,
  pickSixKInstanceXml,
} from "./findFinancialExhibit.js";
import {
  contextHasPreferredCurrency,
  mapFactsToMetrics,
  parseXbrlDocument,
  type MappedXbrlMetric,
} from "./parseXbrlDocument.js";

export type FilingXbrlSource = "6k-xbrl" | "10q-xbrl" | "10k-xbrl";

export interface FilingXbrlExtractionResult {
  filing: SecFinancialFilingRow;
  documentName: string;
  row: FinancialPeriodRow;
  source: FilingXbrlSource;
}

/** @deprecated Use FilingXbrlExtractionResult */
export type SixKExtractionResult = FilingXbrlExtractionResult;

function inferFiscalYear(end: string): number | null {
  const y = Number(end.slice(0, 4));
  return Number.isFinite(y) ? y : null;
}

function xbrlSourceLabel(form: string | null | undefined): FilingXbrlSource {
  const f = String(form || "").toUpperCase();
  if (f.startsWith("10-K") || f.startsWith("20-F") || f.startsWith("40-F")) return "10k-xbrl";
  if (f.startsWith("10-Q")) return "10q-xbrl";
  return "6k-xbrl";
}

function resolveFpForFilingContext(
  filing: SecFinancialFilingRow,
  contextStart: string | null,
  end: string
): NormalizedFiscalPeriod | null {
  // Annual reports: full-year duration → FY; ~90-day column → Q4.
  if (is10KForm(filing.form) && contextStart) {
    const bucket = classifyDuration(durationDays({ start: contextStart, end, val: 0 }));
    if (bucket === "quarter") return "Q4";
    if (bucket === "annual_ytd") return "FY";
    return null;
  }
  if (is10KForm(filing.form) && !contextStart) return "FY";
  const obsLike = {
    form: filing.form,
    fp: contextStart ? "Q2" : "FY",
    fy: inferFiscalYear(end),
    end,
    start: contextStart,
    filed: filing.filingDate?.slice(0, 10) ?? null,
    accn: filing.accessionNumber,
  };
  return normalizeFiscalPeriod(obsLike as never, contextStart ? "quarterly" : "annual");
}

function buildRowFromMetrics(
  filing: SecFinancialFilingRow,
  documentName: string,
  metrics: Partial<Record<string, { value: number; tag: string; contextRef: string }>>,
  contextEnd: string,
  contextStart: string | null
): FinancialPeriodRow | null {
  const end = contextEnd.slice(0, 10);
  const filed = filing.filingDate?.slice(0, 10) ?? null;
  const source = xbrlSourceLabel(filing.form);
  const fp = resolveFpForFilingContext(filing, contextStart, end);
  if (!fp) return null;

  const metricValues: FinancialPeriodRow["metrics"] = {};
  const metricSources: FinancialPeriodRow["metricSources"] = {};
  for (const [key, pick] of Object.entries(metrics)) {
    if (!pick) continue;
    metricValues[key as keyof typeof metricValues] = pick.value;
    metricSources[key as keyof typeof metricSources] = {
      gaapTag: pick.tag,
      namespace: source,
      accn: filing.accessionNumber,
      filed,
      form: filing.form,
    };
  }
  if (!Object.keys(metricValues).length) return null;

  const form = String(filing.form || "").toUpperCase();
  const reasonLabel =
    source === "10q-xbrl"
      ? "10-Q"
      : source === "6k-xbrl"
        ? "6-K"
        : form.startsWith("20-F")
          ? "20-F"
          : form.startsWith("40-F")
            ? "40-F"
            : "10-K";

  return {
    end,
    filed,
    form: filing.form,
    fp,
    fy: inferFiscalYear(end),
    accessionNumber: filing.accessionNumber,
    metrics: metricValues,
    metricDetails: {},
    metricSources,
    derived: {},
    inclusionReason: `${reasonLabel} XBRL (${documentName})`,
  };
}

function scoreContextCandidate(
  end: string,
  start: string | null,
  metricCount: number,
  preferredPeriodEnd: string | null,
  preferAnnual = false,
  preferredCurrency = false
): number {
  let score = metricCount;
  const endDay = end.slice(0, 10);
  if (preferredPeriodEnd && endDay === preferredPeriodEnd) score += 10_000;
  // Match Company Facts USD columns when a filing also publishes local currency.
  if (preferredCurrency) score += 4_000;
  if (start) {
    const bucket = classifyDuration(durationDays({ start, end: endDay, val: 0 }));
    if (preferAnnual) {
      // 20-F / 10-K annual supplement: prefer the twelve-month column.
      if (bucket === "annual_ytd") score += 8_000;
      else if (bucket === "quarter") score += 500;
      else if (bucket === "h1_ytd") score += 200;
      else if (bucket === "nine_m_ytd") score += 100;
    } else if (bucket === "quarter") {
      score += 5_000;
    } else if (bucket === "h1_ytd") {
      score += 1_000;
    } else if (bucket === "nine_m_ytd") {
      score += 500;
    } else if (bucket === "annual_ytd") {
      score += 200;
    }
  } else {
    // Instant-only contexts are useful for balance sheet merge, not as the primary row.
    score -= 50;
  }
  return score;
}

function pickBestContextRow(
  filing: SecFinancialFilingRow,
  documentName: string,
  content: string,
  preferredPeriodEnd: string | null = null,
  preferAnnual = false
): FinancialPeriodRow | null {
  const parsed = parseXbrlDocument(content);
  const byContext = mapFactsToMetrics(parsed);
  if (!byContext.size) return null;

  let best: {
    contextId: string;
    end: string;
    start: string | null;
    metricCount: number;
    score: number;
  } | null = null;

  for (const [contextId, metrics] of byContext) {
    const ctx = parsed.contexts.get(contextId);
    const end = ctx?.end ?? ctx?.instant;
    if (!end) continue;
    const metricCount = Object.keys(metrics).length;
    const start = ctx?.start ?? null;
    const score = scoreContextCandidate(
      end,
      start,
      metricCount,
      preferredPeriodEnd,
      preferAnnual,
      contextHasPreferredCurrency(metrics)
    );
    if (!best || score > best.score) {
      best = { contextId, end, start, metricCount, score };
    }
  }
  if (!best || best.metricCount < 2) return null;

  const duration = best.start
    ? classifyDuration(durationDays({ start: best.start, end: best.end, val: 0 }))
    : "annual_ytd";

  // Merge instant (balance-sheet) facts from the same period end into the
  // duration income/cash-flow context — filings usually split them.
  // Prefer USD instant columns when both local-currency and USD exist.
  const merged: Partial<Record<string, MappedXbrlMetric>> = {
    ...(byContext.get(best.contextId) ?? {}),
  };
  const bestEnd = best.end.slice(0, 10);
  const preferUsdBalance = contextHasPreferredCurrency(byContext.get(best.contextId));
  for (const [contextId, metrics] of byContext) {
    if (contextId === best.contextId) continue;
    const ctx = parsed.contexts.get(contextId);
    const instant = (ctx?.instant ?? (!ctx?.start ? ctx?.end : null))?.slice(0, 10);
    if (!instant || instant !== bestEnd) continue;
    if (preferUsdBalance && !contextHasPreferredCurrency(metrics)) continue;
    for (const [key, pick] of Object.entries(metrics)) {
      if (!pick) continue;
      if (merged[key] != null) continue;
      merged[key] = pick;
    }
  }
  const keepStart =
    duration === "quarter" ||
    duration === "h1_ytd" ||
    duration === "nine_m_ytd" ||
    duration === "annual_ytd";
  return buildRowFromMetrics(
    filing,
    documentName,
    merged,
    best.end,
    keepStart ? best.start : null
  );
}

async function loadFilingXbrlDocument(
  ref: EdgarFilingRef,
  items: ReturnType<typeof normalizeIndexItems>
): Promise<{ documentName: string; content: string } | null> {
  const instanceXml = pickSixKInstanceXml(items);
  if (instanceXml) {
    const content = await fetchEdgarDocument(ref, instanceXml);
    if (content.includes("contextRef") || content.includes("ix:nonFraction")) {
      return { documentName: instanceXml, content };
    }
  }

  const exhibit = pickBestSixKFinancialExhibit(items);
  if (!exhibit) return null;
  const content = await fetchEdgarDocument(ref, exhibit.documentName);
  if (!content.includes("ix:nonFraction") && !content.includes("contextRef")) return null;
  return { documentName: exhibit.documentName, content };
}

export interface ExtractFilingFinancialOptions {
  /** Prefer contexts ending on this date (typically the 10-Q reportDate). */
  preferredPeriodEnd?: string | null;
  /** Prefer twelve-month (FY) contexts — used for 20-F / 10-K annual lag fill. */
  preferAnnual?: boolean;
}

/** Extract one period from a 10-Q / 6-K / 10-K filing's XBRL (instance or exhibit). */
export async function extractFilingFinancialPeriod(
  filerCik: number | string,
  filing: SecFinancialFilingRow,
  options: ExtractFilingFinancialOptions = {}
): Promise<FilingXbrlExtractionResult | null> {
  if (!is10QForm(filing.form) && !is10KForm(filing.form)) return null;

  const ref: EdgarFilingRef = { filerCik, accessionNumber: filing.accessionNumber };
  const index = await fetchEdgarFilingIndex(ref);
  const items = normalizeIndexItems(index.directory?.item);
  if (!filingHasFinancialXbrl(items)) return null;

  const doc = await loadFilingXbrlDocument(ref, items);
  if (!doc) return null;

  const preferred =
    options.preferredPeriodEnd?.slice(0, 10) ||
    filing.reportDate?.slice(0, 10) ||
    null;
  const row = pickBestContextRow(
    filing,
    doc.documentName,
    doc.content,
    preferred,
    Boolean(options.preferAnnual)
  );
  if (!row) return null;
  if (options.preferAnnual && row.fp !== "FY") return null;

  return {
    filing,
    documentName: doc.documentName,
    row,
    source: xbrlSourceLabel(filing.form),
  };
}

/** @deprecated Use extractFilingFinancialPeriod */
export async function extractSixKFinancialPeriod(
  filerCik: number | string,
  filing: SecFinancialFilingRow
): Promise<FilingXbrlExtractionResult | null> {
  return extractFilingFinancialPeriod(filerCik, filing);
}

export interface SupplementFilingXbrlOptions {
  maxFilings?: number;
  annualRows?: FinancialPeriodRow[];
}

async function supplementQuarterlyFromFilingXbrl(
  filerCik: number | string,
  candidateFilings: SecFinancialFilingRow[],
  existingQuarterly: FinancialPeriodRow[],
  options: SupplementFilingXbrlOptions = {}
): Promise<FinancialPeriodRow[]> {
  const maxFilings = Math.min(4, Math.max(1, options.maxFilings ?? 3));
  const existingKeys = new Set(existingQuarterly.map((row) => `${row.fp}|${row.end}`));
  const existingEnds = new Set(
    existingQuarterly.map((row) => row.end?.slice(0, 10)).filter(Boolean) as string[]
  );
  const added: FinancialPeriodRow[] = [];

  for (const filing of candidateFilings.slice(0, maxFilings)) {
    try {
      const result = await extractFilingFinancialPeriod(filerCik, filing, {
        preferredPeriodEnd: filing.reportDate,
      });
      if (!result?.row) continue;
      const endKey = result.row.end?.slice(0, 10);
      if (endKey && existingEnds.has(endKey)) continue;
      const key = `${result.row.fp}|${result.row.end}`;
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      if (endKey) existingEnds.add(endKey);
      const [enriched] = enrichPeriodRows([result.row], "quarterly", {
        annual: options.annualRows ?? [],
        quarterly: [...existingQuarterly, ...added],
      });
      added.push(enriched ?? result.row);
      break;
    } catch {
      // Non-fatal — companyfacts remains primary.
    }
  }

  if (!added.length) return existingQuarterly;
  return [...existingQuarterly, ...added].sort((a, b) => String(b.end).localeCompare(String(a.end)));
}

/**
 * Add newer interim periods from recent financial 6-K XBRL when companyfacts lag.
 * Only scans a few candidate filings; failures are non-fatal.
 */
export async function supplementQuarterlyFromLatestSixK(
  filerCik: number | string,
  candidateFilings: SecFinancialFilingRow[],
  existingQuarterly: FinancialPeriodRow[],
  options: SupplementFilingXbrlOptions = {}
): Promise<FinancialPeriodRow[]> {
  return supplementQuarterlyFromFilingXbrl(
    filerCik,
    candidateFilings,
    existingQuarterly,
    options
  );
}

/**
 * Add newer US 10-Q periods from filing XBRL when Company Facts lag submissions.
 */
export async function supplementQuarterlyFromLatestTenQ(
  filerCik: number | string,
  candidateFilings: SecFinancialFilingRow[],
  existingQuarterly: FinancialPeriodRow[],
  options: SupplementFilingXbrlOptions = {}
): Promise<FinancialPeriodRow[]> {
  return supplementQuarterlyFromFilingXbrl(
    filerCik,
    candidateFilings,
    existingQuarterly,
    options
  );
}

/**
 * Add a newer FY row from 20-F / 10-K XBRL when Company Facts annual periods lag
 * (common for IFRS foreign issuers such as TSM).
 */
export async function supplementAnnualFromLatestAnnualFiling(
  filerCik: number | string,
  candidateFilings: SecFinancialFilingRow[],
  existingAnnual: FinancialPeriodRow[],
  options: SupplementFilingXbrlOptions = {}
): Promise<FinancialPeriodRow[]> {
  const maxFilings = Math.min(3, Math.max(1, options.maxFilings ?? 2));
  const existingEnds = new Set(
    existingAnnual.map((row) => row.end?.slice(0, 10)).filter(Boolean) as string[]
  );
  const added: FinancialPeriodRow[] = [];

  for (const filing of candidateFilings.slice(0, maxFilings)) {
    try {
      const result = await extractFilingFinancialPeriod(filerCik, filing, {
        preferredPeriodEnd: filing.reportDate,
        preferAnnual: true,
      });
      if (!result?.row || result.row.fp !== "FY") continue;
      const endKey = result.row.end?.slice(0, 10);
      if (!endKey || existingEnds.has(endKey)) continue;
      existingEnds.add(endKey);
      const [enriched] = enrichPeriodRows([result.row], "annual", {
        annual: [...existingAnnual, ...added],
        quarterly: [],
      });
      added.push(enriched ?? result.row);
      break;
    } catch {
      // Non-fatal — companyfacts remains primary.
    }
  }

  if (!added.length) return existingAnnual;
  return [...existingAnnual, ...added].sort((a, b) => String(b.end).localeCompare(String(a.end)));
}
