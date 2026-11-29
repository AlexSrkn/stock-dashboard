import test from "node:test";
import assert from "node:assert/strict";
import type { FinancialPeriodRow, SecFinancialFilingRow } from "./types.js";
import {
  isUsTenKFiling,
  mergeTenKQuarterIntoQ4,
  rankTenKFilingsForQ4,
  shouldEnrichQ4FromTenK,
} from "./tenKQ4Supplement.js";

function q4Row(partial: Partial<FinancialPeriodRow> = {}): FinancialPeriodRow {
  return {
    end: "2026-09-26",
    filed: "2026-11-03",
    form: "10-K",
    fp: "Q4",
    fy: 2026,
    accessionNumber: "0000320193-26-000116",
    metrics: {
      revenue: 114_477_000_000,
      net_income: 30_711_000_000,
    },
    metricDetails: {},
    metricSources: {},
    derived: {},
    inclusionReason: "synthesized Q4 from annual FY minus Q1–Q3",
    ...partial,
  };
}

function filing(partial: Partial<SecFinancialFilingRow> = {}): SecFinancialFilingRow {
  return {
    form: "10-K",
    filingDate: "2026-11-03",
    reportDate: "2026-09-26",
    accessionNumber: "0000320193-26-000116",
    primaryDocument: "aapl-20260926.htm",
    description: "10-K",
    items: null,
    isXBRL: true,
    href: "",
    ...partial,
  };
}

test("isUsTenKFiling accepts 10-K only", () => {
  assert.equal(isUsTenKFiling(filing({ form: "10-K" })), true);
  assert.equal(isUsTenKFiling(filing({ form: "10-K/A" })), true);
  assert.equal(isUsTenKFiling(filing({ form: "10-Q" })), false);
});

test("shouldEnrichQ4FromTenK when Q4 lacks EPS", () => {
  assert.equal(shouldEnrichQ4FromTenK([q4Row()], [filing()]), true);
  assert.equal(
    shouldEnrichQ4FromTenK(
      [q4Row({ metrics: { ...q4Row().metrics, eps_diluted: 2.1, eps_basic: 2.11, weighted_average_diluted_shares: 14e9 } })],
      [filing()]
    ),
    false
  );
});

test("mergeTenKQuarterIntoQ4 fills EPS/shares without clobbering revenue", () => {
  const fromFiling = q4Row({
    metrics: {
      revenue: 1, // should not overwrite existing revenue
      eps_basic: 2.11,
      eps_diluted: 2.1,
      weighted_average_diluted_shares: 14_630_318_000,
    },
    metricSources: {
      eps_diluted: {
        gaapTag: "EarningsPerShareDiluted",
        namespace: "10k-xbrl",
        accn: "x",
        filed: "2026-11-03",
        form: "10-K",
      },
    },
    inclusionReason: "10-K XBRL (aapl-20260926.htm)",
  });
  const merged = mergeTenKQuarterIntoQ4(q4Row(), fromFiling);
  assert.equal(merged.metrics.revenue, 114_477_000_000);
  assert.equal(merged.metrics.eps_diluted, 2.1);
  assert.equal(merged.metrics.eps_basic, 2.11);
  assert.equal(merged.metrics.weighted_average_diluted_shares, 14_630_318_000);
  assert.match(String(merged.inclusionReason), /10-K XBRL/i);
});

test("rankTenKFilingsForQ4 sorts by report date", () => {
  const ranked = rankTenKFilingsForQ4([
    filing({ reportDate: "2025-09-27", primaryDocument: "old.htm" }),
    filing({ form: "10-Q", reportDate: "2026-06-27", primaryDocument: "q.htm" }),
    filing({ reportDate: "2026-09-26", primaryDocument: "new.htm" }),
  ]);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0]?.primaryDocument, "new.htm");
});
