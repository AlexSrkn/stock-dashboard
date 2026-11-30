import { formatSecCik, SecHttpError, secThrottle } from "../http.js";
import { downloadSecSubmissionsByTicker, lookupCikFromTicker } from "../submissions.js";
import { mapSicToSectorIndustry } from "../../stocks/sicMapping.js";
import { getStocksRepository } from "../../stocks/stocksRepository.js";
import { fetchCompanyFacts } from "./companyFacts.js";
import { discoverFinancialFilings } from "./discoverFilings.js";
import { pickDerivedLatest } from "./derivedMetrics.js";
import {
  buildFinancialsFromPeriods,
  extractFinancialsFromCompanyFacts,
} from "./extractFacts.js";
import { tryPersistFinancials } from "./financialsRepository.js";
import { parse8kEarningsReleases } from "./parse8kEarnings.js";
import {
  rankFinancialSixKFilings,
  shouldSupplementFromSixK,
} from "./foreignFiler.js";
import {
  supplementAnnualFromLatestAnnualFiling,
  supplementQuarterlyFromLatestSixK,
  supplementQuarterlyFromLatestTenQ,
} from "./sixK/extractSixKFinancials.js";
import {
  rankAnnualFilingsForSupplement,
  shouldSupplementFromAnnualFiling,
} from "./annualFilingSupplement.js";
import {
  rankTenQFilingsForSupplement,
  shouldSupplementFromTenQ,
} from "./tenQSupplement.js";
import {
  enrichQuarterlyQ4FromTenK,
  shouldEnrichQ4FromTenK,
} from "./tenKQ4Supplement.js";
import type { FilingsFundamentalsResponse } from "./types.js";

export interface GetFilingsFundamentalsOptions {
  annualFilingLimit?: number;
  quarterlyFilingLimit?: number;
  currentFilingLimit?: number;
  annualPeriodLimit?: number;
  quarterlyPeriodLimit?: number;
}

/**
 * Dual-listed / OTC siblings that appear in SEC company_tickers but have no
 * companyfacts XBRL of their own. Fundamentals live on the related listing.
 */
const FUNDAMENTALS_FACTS_TICKER_ALIASES: Record<string, string> = {
  // Rio Tinto Ltd (ASX/OTC) → Rio Tinto PLC (NYSE ADR) 20-F companyfacts
  RTNTF: "RIO",
};

function buildKnownAccessions(
  filings: FilingsFundamentalsResponse["filings"]
): Set<string> {
  const set = new Set<string>();
  for (const group of Object.values(filings)) {
    for (const row of group) {
      if (row.accessionNumber) set.add(row.accessionNumber);
    }
  }
  return set;
}

function companyFactsMissingMessage(ticker: string, cik: string): string {
  return (
    `No SEC Company Facts XBRL for ${ticker} (CIK ${cik.replace(/^0+/, "")}). ` +
    `This listing may not file structured financials in EDGAR.`
  );
}

async function loadCompanyFactsWithAlias(
  requestedTicker: string,
  ownCik: number
): Promise<{ facts: Awaited<ReturnType<typeof fetchCompanyFacts>>; sourceTicker: string | null; factsCik: number }> {
  try {
    const facts = await fetchCompanyFacts(ownCik);
    return { facts, sourceTicker: null, factsCik: ownCik };
  } catch (err) {
    const isMissing =
      err instanceof SecHttpError &&
      (err.statusCode === 404 || /NoSuchKey/i.test(err.message));
    if (!isMissing) throw err;

    const alias = FUNDAMENTALS_FACTS_TICKER_ALIASES[requestedTicker];
    if (!alias || alias === requestedTicker) {
      throw new SecHttpError(
        companyFactsMissingMessage(requestedTicker, formatSecCik(ownCik)),
        404,
        err instanceof SecHttpError ? err.url : ""
      );
    }

    await secThrottle();
    const factsCik = await lookupCikFromTicker(alias);
    try {
      const facts = await fetchCompanyFacts(factsCik);
      return { facts, sourceTicker: alias, factsCik };
    } catch (aliasErr) {
      if (aliasErr instanceof SecHttpError && aliasErr.statusCode === 404) {
        throw new SecHttpError(
          companyFactsMissingMessage(requestedTicker, formatSecCik(ownCik)),
          404,
          aliasErr.url
        );
      }
      throw aliasErr;
    }
  }
}

export async function getFilingsFundamentals(
  ticker: string,
  options: GetFilingsFundamentalsOptions = {}
): Promise<FilingsFundamentalsResponse> {
  const sym = String(ticker || "")
    .trim()
    .toUpperCase();
  if (!sym) throw new Error("Missing ticker");

  const ownCik = await lookupCikFromTicker(sym);
  const submissions = await downloadSecSubmissionsByTicker({ ticker: sym });
  await secThrottle();

  const { facts: companyFacts, sourceTicker, factsCik } = await loadCompanyFactsWithAlias(
    sym,
    ownCik
  );

  // Use the facts issuer's submissions for filing lists when we aliased
  // (Ltd may have little/no 20-F history).
  const filingsSubmissions =
    sourceTicker != null
      ? await downloadSecSubmissionsByTicker({ ticker: sourceTicker })
      : submissions;
  const filingsCik = sourceTicker != null ? factsCik : ownCik;

  const extracted = extractFinancialsFromCompanyFacts(companyFacts);
  const filings = discoverFinancialFilings(filingsSubmissions, filingsCik, {
    annualLimit: options.annualFilingLimit,
    quarterlyLimit: options.quarterlyFilingLimit,
    currentLimit: options.currentFilingLimit,
  });

  let annualRows = extracted.annual;
  let quarterlyRows = extracted.quarterly;
  // Foreign 20-F (and lagging 10-K): parse annual XBRL when Company Facts is behind.
  if (shouldSupplementFromAnnualFiling(annualRows, filings["10-K"])) {
    await secThrottle();
    annualRows = await supplementAnnualFromLatestAnnualFiling(
      filingsCik,
      rankAnnualFilingsForSupplement(filings["10-K"]),
      annualRows,
      { maxFilings: 2 }
    );
  }
  const sixKFilings = filings["10-Q"].filter((row) =>
    String(row.form || "").toUpperCase().includes("6-K")
  );
  if (shouldSupplementFromSixK(filingsSubmissions, companyFacts, quarterlyRows, sixKFilings)) {
    quarterlyRows = await supplementQuarterlyFromLatestSixK(
      filingsCik,
      rankFinancialSixKFilings(sixKFilings),
      quarterlyRows,
      { maxFilings: 3, annualRows }
    );
  }
  // Domestic issuers: when Company Facts lag a filed 10-Q (e.g. POOL Q2 2026),
  // parse that filing's XBRL instance directly.
  if (shouldSupplementFromTenQ(quarterlyRows, filings["10-Q"])) {
    quarterlyRows = await supplementQuarterlyFromLatestTenQ(
      filingsCik,
      rankTenQFilingsForSupplement(filings["10-Q"]),
      quarterlyRows,
      { maxFilings: 2, annualRows }
    );
  }

  const annualLimit = options.annualPeriodLimit ?? 5;
  const quarterlyLimit = options.quarterlyPeriodLimit ?? 8;
  let rebuilt = buildFinancialsFromPeriods(annualRows, quarterlyRows);
  // Company Facts often omits Q4 EPS/shares; pull "three months ended" from the 10-K XBRL.
  if (shouldEnrichQ4FromTenK(rebuilt.quarterly, filings["10-K"], filings["8-K"])) {
    await secThrottle();
    const enrichedQuarterly = await enrichQuarterlyQ4FromTenK(
      filingsCik,
      filings["10-K"],
      rebuilt.quarterly,
      {
        maxFilings: 2,
        annualRows,
        eightKFilings: filings["8-K"],
      }
    );
    rebuilt = buildFinancialsFromPeriods(annualRows, enrichedQuarterly);
  }
  const annual = rebuilt.annual.slice(0, annualLimit);
  const quarterly = rebuilt.quarterly.slice(0, quarterlyLimit);
  const earningsReleases = parse8kEarningsReleases(companyFacts, filings["8-K"]);

  const sic = submissions.sic ? String(submissions.sic).trim() : null;
  const sicDescription = submissions.sicDescription
    ? String(submissions.sicDescription).trim()
    : null;
  const { sector, industry } = mapSicToSectorIndustry(sic, sicDescription);
  const companyName = submissions.name ? String(submissions.name).trim() : null;
  // Keep the requested listing's own CIK on the stocks row (identity), not the alias.
  await getStocksRepository().upsert({
    ticker: sym,
    companyName,
    sector,
    industry,
    sic,
    sicDescription,
    cik: formatSecCik(ownCik),
  });
  const stored = await getStocksRepository().getByTicker(sym);

  const derived = pickDerivedLatest(annual, quarterly);
  const supplemented =
    annualRows !== extracted.annual ||
    quarterlyRows !== extracted.quarterly ||
    annual[0]?.end !== extracted.annual[0]?.end ||
    quarterly[0]?.end !== extracted.quarterly[0]?.end;

  const response: FilingsFundamentalsResponse = {
    ticker: sym,
    cik: formatSecCik(factsCik),
    entityName: submissions.name || companyFacts.entityName || "",
    source: supplemented ? "sec-company-facts+filing-xbrl" : "sec-company-facts",
    fundamentalsSourceTicker: sourceTicker,
    classification: stored
      ? {
          sector: stored.sector,
          industry: stored.industry,
          sic: stored.sic,
          sicDescription: stored.sicDescription,
        }
      : sector || industry || sic
        ? { sector, industry, sic, sicDescription }
        : null,
    latest: rebuilt.latest,
    annual,
    quarterly,
    statements: {
      incomeStatement: {
        ...rebuilt.statements.incomeStatement,
        annual: rebuilt.statements.incomeStatement.annual.slice(0, annualLimit),
        quarterly: rebuilt.statements.incomeStatement.quarterly.slice(0, quarterlyLimit),
      },
      balanceSheet: {
        ...rebuilt.statements.balanceSheet,
        annual: rebuilt.statements.balanceSheet.annual.slice(0, annualLimit),
        quarterly: rebuilt.statements.balanceSheet.quarterly.slice(0, quarterlyLimit),
      },
      cashFlow: {
        ...rebuilt.statements.cashFlow,
        annual: rebuilt.statements.cashFlow.annual.slice(0, annualLimit),
        quarterly: rebuilt.statements.cashFlow.quarterly.slice(0, quarterlyLimit),
      },
    },
    derivedLatest: derived.values,
    derivedPeriodLabels: derived.periodLabels,
    earningsReleases,
    filings,
  };

  await tryPersistFinancials({
    cik: response.cik,
    ticker: sourceTicker ?? sym,
    annual,
    quarterly,
    earningsReleases,
    knownAccessions: buildKnownAccessions(filings),
  });

  return response;
}
