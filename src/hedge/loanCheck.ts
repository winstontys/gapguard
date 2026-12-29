import { isLiveMode } from "../config.js";
import { logger } from "../logger.js";
import { getPriceReading } from "../market/gap.js";
import { insertHedge, listHedgeFillsBetween, listHedgedTickers, listPendingHedges } from "../portfolio/db.js";
import { protectionShortShares } from "../protection/plan.js";
import { resolveTicker } from "../xstocks/resolver.js";
import { isHedgeRunning } from "./journal.js";
import { listStuckLoans, type StuckLoan } from "./openShorts.js";
import { readHedgeAccounts } from "./wallets.js";

/** triggered_by for a hedge that ended without Afterbell: liquidated, or repaid on Kamino's own site. */
export const CLOSED_ELSEWHERE = "elsewhere";
/** A loan this new may not be visible on every Solana server yet. */
const SETTLED_AFTER_MS = 10 * 60_000;

export interface LoanCheck {
  /** Hedges whose loan is gone. They are recorded as closed now. */
  ended: string[];
  /** Borrowed but never sold, so they protect nothing. */
  stuck: StuckLoan[];
}

/** Compares the record of real hedges with the loans behind them. In practice there are none. */
export async function checkLoans(now = Date.now()): Promise<LoanCheck> {
  if (!isLiveMode || isHedgeRunning() || listPendingHedges().length > 0) return { ended: [], stuck: [] };
  const ended: string[] = [];
  for (const ticker of listHedgedTickers()) {
    const xstock = resolveTicker(ticker);
    const fills = listHedgeFillsBetween(ticker, 0, now + 1);
    const { total } = protectionShortShares(fills);
    const last = fills.at(-1);
    if (!xstock || !last || total * last.priceUsd < 1 || now - last.ts < SETTLED_AFTER_MS) continue;
    const accounts = await readHedgeAccounts([xstock.mint]);
    if (accounts.length === 0 || accounts.some((a) => a.account.debts.has(xstock.mint))) continue;
    const price = await getPriceReading(ticker);
    // Someone may have started closing it while this was being read.
    if (isHedgeRunning() || protectionShortShares(listHedgeFillsBetween(ticker, 0, Date.now() + 1)).total !== total) continue;
    insertHedge({
      xstockTicker: ticker,
      mint: xstock.mint,
      side: "unwind",
      gapPctAtHedge: null,
      triggeredBy: CLOSED_ELSEWHERE,
      ts: Date.now(),
      usdAmount: total * price.livePrice,
      priceUsd: price.livePrice,
      txSignature: null,
      status: "confirmed",
      notes: "Its loan on Kamino was already gone, so it ended outside Afterbell. The price is an estimate.",
    });
    logger.warn({ ticker, total }, "a hedge ended outside Afterbell");
    ended.push(ticker);
  }
  return { ended, stuck: await listStuckLoans() };
}
