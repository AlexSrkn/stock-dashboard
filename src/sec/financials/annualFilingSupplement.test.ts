import test from "node:test";
import assert from "node:assert/strict";
import type { FinancialPeriodRow, SecFinancialFilingRow } from "./types.js";
import {
  isAnnualReportFiling,
  isForeignAnnualFiling,
  rankAnnualFilingsForSupplement,
  shouldSupplementFromAnnualFiling,
} from "./annualFilingSupplement.js";

function filing(partial: Partial<SecFinancialFilingRow>): SecFinancialFilingRow {
  return {
    form: "20-F",
    filingDate: "2026-04-16",
    reportDate: "2025-12-31",
    accessionNumber: "0001628280-26-025362",
    primaryDocument: "tsm-20251231.htm",
    description: "20-F",
    items: null,
    isXBRL: true,
    href: "",
    ...partial,
  };
}

test("isForeignAnnualFiling accepts 20-F / 40-F", () => {
  assert.equal(isForeignAnnualFiling(filing({ form: "20-F" })), true);
  assert.equal(isForeignAnnualFiling(filing({ form: "40-F" })), true);
  assert.equal(isForeignAnnualFiling(filing({ form: "10-K" })), false);
  assert.equal(isAnnualReportFiling(filing({ form: "10-K" })), true);
});

test("shouldSupplementFromAnnualFiling when 20-F is newer than facts FY", () => {
  const annual = [
    { end: "2024-12-31", filed: "2025-04-17", fp: "FY" } as FinancialPeriodRow,
  ];
  assert.equal(
    shouldSupplementFromAnnualFiling(annual, [
      filing({ reportDate: "2025-12-31", filingDate: "2026-04-16" }),
    ]),
    true
  );
  assert.equal(
    shouldSupplementFromAnnualFiling(annual, [
      filing({ reportDate: "2024-12-31", filingDate: "2025-04-17" }),
    ]),
    false
  );
});

test("shouldSupplementFromAnnualFiling when no annual facts yet", () => {
  assert.equal(shouldSupplementFromAnnualFiling([], [filing({})]), true);
});

test("rankAnnualFilingsForSupplement sorts by report date", () => {
  const ranked = rankAnnualFilingsForSupplement([
    filing({ reportDate: "2024-12-31", primaryDocument: "old.htm" }),
    filing({ form: "6-K", reportDate: "2026-09-30", primaryDocument: "sixk.htm" }),
    filing({ reportDate: "2025-12-31", primaryDocument: "new.htm" }),
  ]);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0]?.primaryDocument, "new.htm");
});
