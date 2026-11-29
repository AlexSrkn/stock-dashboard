import type { FinancialMetricKey } from "./types.js";

export type EarningsExhibitMetrics = Partial<Record<FinancialMetricKey, number>>;

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&#160;/gi, " ")
    .replace(/&#58;/gi, ":")
    .replace(/&amp;/gi, "&")
    .replace(/&#8220;|&#8221;|&quot;/gi, '"')
    .replace(/&#8217;/gi, "'");
}

/** Plain text from an HTML earnings exhibit (keeps digit separators). */
export function htmlToEarningsText(html: string): string {
  return decodeEntities(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseNumberToken(raw: string): number | null {
  const cleaned = raw.replace(/[$,]/g, "").trim();
  if (!cleaned || cleaned === "—" || cleaned === "-") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * Apple-style condensed statements list four columns:
 * Three months current | Three months prior | Twelve months current | Twelve months prior.
 * Take the first numeric as the current quarter.
 */
function firstOfFourColumnRow(text: string, labelRe: RegExp): number | null {
  const m = text.match(labelRe);
  if (!m || m.index == null) return null;
  const slice = text.slice(m.index, m.index + 220);
  const nums = [...slice.matchAll(/\$?\s*(-?[\d,]+(?:\.\d+)?)/g)]
    .map((x) => parseNumberToken(x[1] || ""))
    .filter((n): n is number => n != null);
  // Skip the label's own digits if any; prefer values after the label match.
  return nums[0] ?? null;
}

/**
 * Pull current-quarter EPS / diluted shares from a non-XBRL earnings exhibit.
 * Designed for US 8-K Item 2.02 press-release tables (e.g. Apple).
 */
export function extractQuarterMetricsFromEarningsHtml(html: string): EarningsExhibitMetrics | null {
  const text = htmlToEarningsText(html);
  if (!text) return null;

  const out: EarningsExhibitMetrics = {};

  // Statement table: "Earnings per share: Basic $ 2.11 $ … Diluted $ 2.10 $ …"
  const epsSection = text.match(
    /Earnings per share\s*:?\s*Basic\s*\$?\s*(-?[\d,.]+)\s*\$?\s*(-?[\d,.]+)\s*\$?\s*(-?[\d,.]+)\s*\$?\s*(-?[\d,.]+)\s*Diluted\s*\$?\s*(-?[\d,.]+)\s*\$?\s*(-?[\d,.]+)\s*\$?\s*(-?[\d,.]+)\s*\$?\s*(-?[\d,.]+)/i
  );
  if (epsSection) {
    const basic = parseNumberToken(epsSection[1] || "");
    const diluted = parseNumberToken(epsSection[5] || "");
    if (basic != null && basic < 100) out.eps_basic = basic;
    if (diluted != null && diluted < 100) out.eps_diluted = diluted;
  } else {
    const basic = firstOfFourColumnRow(text, /Earnings per share\s*:?\s*Basic\b/i);
    const diluted = firstOfFourColumnRow(text, /Earnings per share[\s\S]{0,160}?\bDiluted\s*\$/i);
    if (basic != null && basic < 100) out.eps_basic = basic;
    if (diluted != null && diluted < 100) out.eps_diluted = diluted;
  }

  // Shares used in computing EPS — Diluted row (often thousands).
  const sharesSection = text.match(
    /Shares used in computing earnings per share[\s\S]{0,160}?Diluted\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)/i
  );
  const sharesAlt = sharesSection
    ? parseNumberToken(sharesSection[1] || "")
    : firstOfFourColumnRow(text, /Shares used in computing earnings per share[\s\S]{0,120}?Diluted\b/i);
  if (sharesAlt != null && sharesAlt > 1_000_000) {
    out.weighted_average_diluted_shares =
      sharesAlt < 1_000_000_000 ? Math.round(sharesAlt * 1000) : Math.round(sharesAlt);
  }

  if (!Object.keys(out).length) return null;
  return out;
}
