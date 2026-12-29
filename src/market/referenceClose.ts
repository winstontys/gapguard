import { fetchPatiently, shareFor } from "./http.js";
import { logger } from "../logger.js";
import { health } from "../ops/health.js";
import { closedSession, isMarketOpen } from "./clock.js";

export interface ReferenceClose {
  ticker: string;
  closePrice: number;
  /** Trading-session date (YYYY-MM-DD, America/New_York) this price belongs to. */
  closeDate: string;
  /** The last close that is final, which is what a stock's move is measured from. While the market is open that is the session before. Null if Yahoo left it out. */
  lastClose: { price: number; date: string } | null;
  fetchedAt: Date;
}

export interface DailyBar {
  /** Session date, YYYY-MM-DD in America/New_York. */
  date: string;
  /** Session start (09:30 ET) as epoch ms - Yahoo stamps daily bars at the open. */
  sessionStartTs: number;
  open: number | null;
  close: number | null;
  /** Going ex that day, in dollars. */
  dividend?: number;
}

const CHART_BASE_URL = "https://query2.finance.yahoo.com/v8/finance/chart";
const SETTLED_TTL_MS = 15 * 60 * 1000; // a settled daily close doesn't change more often than this
/** While the market trades, and until the closing auction has settled, the price still moves. */
const MOVING_TTL_MS = 60 * 1000;
const SETTLES_WITHIN_MS = 30 * 60 * 1000;

interface CacheEntry {
  value: ReferenceClose;
  marketOpenAtFetch: boolean;
  tradedAt: number;
}

const cache = new Map<string, CacheEntry>();

// en-CA happens to format as YYYY-MM-DD, which saves manually assembling the string.
const nyDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

interface YahooChartResult {
  meta: { regularMarketPrice?: number; regularMarketTime?: number };
  timestamp?: number[];
  events?: { dividends?: Record<string, { amount: number; date: number }> };
  indicators?: { quote?: Array<{ open?: Array<number | null>; close?: Array<number | null> }> };
}

interface YahooChartResponse {
  chart: {
    result?: YahooChartResult[];
    error?: { code: string; description: string } | null;
  };
}

/** After a failure, how long the same question isn't asked again, so that trouble at Yahoo doesn't turn into a flood from here. */
const FAILURE_COUNTS_MS = 30_000;
const asking = new Map<string, Promise<YahooChartResult>>();
const failures = new Map<string, { at: number; err: unknown }>();

function fetchDailyChart(ticker: string, range: string): Promise<YahooChartResult> {
  const key = `${ticker}:${range}`;
  const running = asking.get(key);
  if (running) return running;
  const failure = failures.get(key);
  if (failure && Date.now() - failure.at < FAILURE_COUNTS_MS) return Promise.reject(failure.err);
  failures.delete(key);
  const chart = askYahoo(ticker, range)
    .catch((err: unknown) => {
      failures.set(key, { at: Date.now(), err });
      throw err;
    })
    .finally(() => asking.delete(key));
  asking.set(key, chart);
  return chart;
}

async function askYahoo(ticker: string, range: string): Promise<YahooChartResult> {
  try {
    const chart = await requestDailyChart(ticker, range);
    health.ok("closes");
    return chart;
  } catch (err) {
    health.failed("closes", err);
    throw err;
  }
}

async function requestDailyChart(ticker: string, range: string): Promise<YahooChartResult> {
  const url = new URL(`${CHART_BASE_URL}/${encodeURIComponent(ticker)}`);
  url.searchParams.set("interval", "1d");
  url.searchParams.set("range", range);
  url.searchParams.set("events", "div");

  const res = await fetchPatiently(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; GapGuard/0.1)" } });
  if (!res.ok) {
    throw new Error(`Yahoo Finance chart API returned ${res.status} for ${ticker}`);
  }
  const body = (await res.json()) as YahooChartResponse;
  const result = body.chart.result?.[0];
  if (body.chart.error || !result) {
    throw new Error(`Yahoo Finance has no data for ${ticker}: ${JSON.stringify(body.chart.error ?? "empty result")}`);
  }
  return result;
}

function closeBefore(result: YahooChartResult, date: string): ReferenceClose["lastClose"] {
  const closes = result.indicators?.quote?.[0]?.close ?? [];
  return (result.timestamp ?? [])
    .map((t, i) => ({ price: closes[i] ?? 0, date: nyDateFormatter.format(new Date(t * 1000)) }))
    .filter((c) => c.price > 0 && c.date < date)
    .at(-1) ?? null;
}

/**
 * Most recent regular-session price for a real, publicly-listed US ticker,
 * from Yahoo Finance's unofficial (but free, no-key) chart endpoint. This is
 * the "what your broker still thinks it's worth" anchor Afterbell compares
 * the live 24/7 xStock price against.
 *
 * `regularMarketPrice` tracks the last regular-session trade: while the real
 * market is open that's the live price, while it's closed that's the settled
 * close of the most recent session.
 */
export async function getReferenceClose(ticker: string): Promise<ReferenceClose> {
  const marketOpen = isMarketOpen();
  const cached = cache.get(ticker);
  // A price cached while open is intraday, not a close - never carry it across the open/closed boundary.
  if (
    cached &&
    cached.marketOpenAtFetch === marketOpen &&
    Date.now() - cached.value.fetchedAt.getTime() < (Date.now() - cached.tradedAt < SETTLES_WITHIN_MS ? MOVING_TTL_MS : SETTLED_TTL_MS)
  ) {
    return cached.value;
  }

  let result: YahooChartResult;
  try {
    result = await fetchDailyChart(ticker, "5d");
  } catch (err) {
    // A close read since the market shut is still the last close, however old the reading is.
    if (cached && !marketOpen && !cached.marketOpenAtFetch && cached.value.fetchedAt.getTime() >= closedSession(Date.now()).closeAt) return cached.value;
    throw err;
  }
  const price = result.meta.regularMarketPrice;
  const timeSec = result.meta.regularMarketTime;
  if (price === undefined || timeSec === undefined) {
    throw new Error(`Yahoo Finance returned no regular-market price for ${ticker}`);
  }

  const closeDate = nyDateFormatter.format(new Date(timeSec * 1000));
  const value: ReferenceClose = {
    ticker,
    closePrice: price,
    closeDate,
    lastClose: marketOpen && closeDate === nyDateFormatter.format(new Date()) ? closeBefore(result, closeDate) : { price, date: closeDate },
    fetchedAt: new Date(),
  };
  cache.set(ticker, { value, marketOpenAtFetch: marketOpen, tradedAt: timeSec * 1000 });
  logger.debug({ ticker, value }, "fetched reference close");
  return value;
}

/**
 * Official daily open/close per session, oldest first. The newest bar's
 * close is still moving while that session is open; its open is final once
 * printed.
 */
export function getDailyBars(ticker: string, range = "10d"): Promise<DailyBar[]> {
  return dailyBars(`${ticker}:${range}`, () => fetchDailyBars(ticker, range));
}

// Everyone's report is written at the open, and most people hold the same few stocks.
const dailyBars = shareFor<DailyBar[]>(60_000);

async function fetchDailyBars(ticker: string, range: string): Promise<DailyBar[]> {
  const result = await fetchDailyChart(ticker, range);
  const quote = result.indicators?.quote?.[0];
  const day = (sec: number) => nyDateFormatter.format(new Date(sec * 1000));
  const dividends = new Map(Object.values(result.events?.dividends ?? {}).map((d) => [day(d.date), d.amount]));
  return (result.timestamp ?? []).map((t, i) => ({
    date: day(t),
    sessionStartTs: t * 1000,
    open: quote?.open?.[i] ?? null,
    close: quote?.close?.[i] ?? null,
    dividend: dividends.get(day(t)) ?? 0,
  }));
}
