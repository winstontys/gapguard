import { isMarketOpen } from "../market/clock.js";
import { getGapReading, type GapReading } from "../market/gap.js";
import { resolveXStockFor } from "../xstocks/underlying.js";

/** What the front page shows. Fixed, because anyone can ask for it without signing in. */
const SHOWN = ["SPY", "QQQ", "NVDA", "TSLA", "AAPL", "MSFT", "AMZN", "META"];
const KEEP_MS = 60_000;

export interface PublicGaps {
  open: boolean;
  gaps: Array<{ ticker: string; close: number; closeDate: string; live: number; gapPct: number }>;
}

let kept: { at: number; gaps: Promise<PublicGaps["gaps"]> } | undefined;

async function read(): Promise<PublicGaps["gaps"]> {
  const readings = await Promise.allSettled(SHOWN.map(async (ticker): Promise<GapReading> => getGapReading(resolveXStockFor(ticker) ?? ticker)));
  return readings
    .flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))
    .flatMap(({ underlyingTicker: ticker, livePrice: live, lastClose }) =>
      lastClose ? [{ ticker, close: lastClose.price, closeDate: lastClose.date, live, gapPct: ((live - lastClose.price) / lastClose.price) * 100 }] : []
    )
    .sort((a, b) => Math.abs(b.gapPct) - Math.abs(a.gapPct));
}

/** Today's gaps for a few well-known stocks. Everyone shares one answer for a minute, so visitors can't use this to flood the price services. */
export async function publicGaps(): Promise<PublicGaps> {
  if (!kept || Date.now() - kept.at > KEEP_MS) kept = { at: Date.now(), gaps: read() };
  return { open: isMarketOpen(), gaps: await kept.gaps };
}
