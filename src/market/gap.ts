import { resolveTicker } from "../xstocks/resolver.js";
import { listMappedXStockTickers, resolveUnderlying } from "../xstocks/underlying.js";
import { createTrackedPriceFeed, type TokenPrice } from "./priceFeed.js";
import { getReferenceClose } from "./referenceClose.js";
import { isMarketOpen } from "./clock.js";

/** What a token costs now. Closing a hedge needs no more than this. */
export interface PriceReading {
  xstockTicker: string;
  underlyingTicker: string;
  livePrice: number;
  /** The same for one raw token, for anything that deals in on-chain amounts. */
  token: TokenPrice;
}

export interface GapReading extends PriceReading {
  referenceClose: number;
  referenceCloseDate: string;
  /** (livePrice - referenceClose) / referenceClose * 100 - positive means the xStock has run up since the real market's last close. */
  gapPct: number;
  /** The last close that is final. Differs from `referenceClose` only while the market is open, when that is the broker's price now. */
  lastClose: { price: number; date: string } | null;
  marketOpen: boolean;
}

/** For display and alerts only: a price up to a few seconds old. Hedges price themselves. */
export const getTrackedPrice = createTrackedPriceFeed(() =>
  listMappedXStockTickers().flatMap((ticker) => resolveTicker(ticker)?.mint ?? [])
);

export class UnsupportedTickerError extends Error {}

/** The live price alone, which doesn't depend on the stock market's own prices being reachable. */
export async function getPriceReading(xstockTicker: string): Promise<PriceReading> {
  const ticker = xstockTicker.toUpperCase();
  const xstock = resolveTicker(ticker);
  if (!xstock) throw new UnsupportedTickerError(`unknown xStock ticker: ${ticker}`);

  const underlyingTicker = resolveUnderlying(ticker);
  if (!underlyingTicker) {
    throw new UnsupportedTickerError(`${ticker} has no verified real-market mapping - see data/underlying-map.json`);
  }

  const live = await getTrackedPrice(xstock.mint);
  if (!live) throw new Error(`no live price available for ${ticker} (mint ${xstock.mint})`);
  return { xstockTicker: ticker, underlyingTicker, livePrice: live.usdPrice, token: live.token };
}

/**
 * The core signal: how far has the 24/7 xStock price drifted from the real
 * market's last settled close, and is the real market even open right now
 * to do anything about it.
 */
export async function getGapReading(xstockTicker: string): Promise<GapReading> {
  const underlying = resolveUnderlying(xstockTicker.toUpperCase());
  const [live, ref] = await Promise.all([getPriceReading(xstockTicker), underlying ? getReferenceClose(underlying) : undefined]);
  // getPriceReading has refused a stock without a mapping by now.
  if (!ref) throw new UnsupportedTickerError(`${xstockTicker} has no verified real-market mapping`);
  return {
    ...live,
    referenceClose: ref.closePrice,
    referenceCloseDate: ref.closeDate,
    gapPct: ((live.livePrice - ref.closePrice) / ref.closePrice) * 100,
    lastClose: ref.lastClose,
    marketOpen: isMarketOpen(),
  };
}
