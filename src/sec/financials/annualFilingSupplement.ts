import type { FinancialPeriodRow, SecFinancialFilingRow } from "./types.js";
import { is10KForm } from "./periodUtils.js";

/** 20-F / 40-F / 10-K annual reports (foreign + domestic). */
export function isAnnualReportFiling(filing: SecFinancialFilingRow): boolean {
  return is10KForm(filing.form);
}

export function isForeignAnnualFiling(filing: SecFinancialFilingRow): boolean {
  const form = String(filing.form || "").toUpperCase();
  return (
    form === "20-F" ||
    form === "20-F/A" ||
    form === "40-F" ||
    form === "40-F/A"
  );
}

/**
 * True when submissions list an annual report whose period end is newer than
 * the latest Company Facts annual row (common for IFRS 20-F lag, e.g. TSM).
 */
export function shouldSupplementFromAnnualFiling(
  annual: FinancialPeriodRow[],
  annualFilings: SecFinancialFilingRow[]
): boolean {
  const candidates = annualFilings.filter(isAnnualReportFiling);
  if (!candidates.length) return false;

  const latestAnnualEnd = annual[0]?.end?.slice(0, 10);
  if (!latestAnnualEnd) return true;

  return candidates.some((filing) => {
    const reportDate = filing.reportDate?.slice(0, 10);
    if (reportDate && reportDate > latestAnnualEnd) return true;
    const filed = filing.filingDate?.slice(0, 10);
    const latestFiled = annual[0]?.filed?.slice(0, 10);
    return Boolean(filed && latestFiled && filed > latestFiled && !reportDate);
  });
}

export function rankAnnualFilingsForSupplement(
  filings: SecFinancialFilingRow[]
): SecFinancialFilingRow[] {
  return [...filings].filter(isAnnualReportFiling).sort((a, b) => {
    const aReport = a.reportDate?.slice(0, 10) ?? "";
    const bReport = b.reportDate?.slice(0, 10) ?? "";
    if (aReport !== bReport) return bReport.localeCompare(aReport);
    return String(b.filingDate ?? "").localeCompare(String(a.filingDate ?? ""));
  });
}
