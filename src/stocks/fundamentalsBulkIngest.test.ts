import test from "node:test";
import assert from "node:assert/strict";
import { needsFundamentalsRefresh } from "./fundamentalsBulkIngest.js";

test("needsFundamentalsRefresh when SEC report date is newer", () => {
  assert.equal(
    needsFundamentalsRefresh(
      { maxFiledDate: "2026-07-24", maxPeriodEnd: "2026-06-27" },
      { maxFilingDate: "2026-10-30", maxReportDate: "2026-09-26" }
    ),
    true
  );
});

test("needsFundamentalsRefresh skips when DB already matches SEC", () => {
  assert.equal(
    needsFundamentalsRefresh(
      { maxFiledDate: "2026-10-30", maxPeriodEnd: "2026-09-26" },
      { maxFilingDate: "2026-10-30", maxReportDate: "2026-09-26" }
    ),
    false
  );
});

test("needsFundamentalsRefresh when ticker has no stored periods", () => {
  assert.equal(
    needsFundamentalsRefresh(undefined, {
      maxFilingDate: "2026-10-30",
      maxReportDate: "2026-09-26",
    }),
    true
  );
});
