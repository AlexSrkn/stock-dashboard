import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { extractQuarterMetricsFromEarningsHtml } from "./earningsExhibitParse.js";

test("extractQuarterMetricsFromEarningsHtml parses Apple-style EPS table", () => {
  const html = `
    <html><body>
    Earnings per share: Basic $ 2.11&#160; $ 1.85&#160; $ 9.01&#160; $ 7.49&#160;
    Diluted $ 2.10&#160; $ 1.85&#160; $ 8.98&#160; $ 7.46&#160;
    Shares used in computing earnings per share: Basic 14,570,195&#160; 14,815,307&#160;
    Diluted 14,630,318&#160; 14,863,609&#160; 14,720,306&#160; 15,004,697&#160;
    </body></html>
  `;
  const metrics = extractQuarterMetricsFromEarningsHtml(html);
  assert.ok(metrics);
  assert.equal(metrics.eps_basic, 2.11);
  assert.equal(metrics.eps_diluted, 2.1);
  assert.equal(metrics.weighted_average_diluted_shares, 14_630_318_000);
});

test("extractQuarterMetricsFromEarningsHtml on live Apple exhibit fixture when present", () => {
  const fixture = path.resolve("data/_aapl-8k-ex-full.htm");
  if (!fs.existsSync(fixture)) return;
  const html = fs.readFileSync(fixture, "utf8");
  const metrics = extractQuarterMetricsFromEarningsHtml(html);
  assert.ok(metrics);
  assert.equal(metrics?.eps_diluted, 2.1);
  assert.equal(metrics?.eps_basic, 2.11);
  assert.equal(metrics?.weighted_average_diluted_shares, 14_630_318_000);
});
