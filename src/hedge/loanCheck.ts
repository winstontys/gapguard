import { isLiveMode } from "../config.js";
import { logger } from "../logger.js";
import { getPriceReading } from "../market/gap.js";
import { insertHedge, FOREVER, listHedgeFillsBetween, listHedgedTickers, listPendingHedges } from "../portfolio/db.js";
import { protectionShortShares } from "../protection/plan.js";
import { currentUserId } from "../users/context.js";
import { resolveTicker } from "../xstocks/resolver.js";
import { isHedgeRunning } from "./journal.js";
import { listStuckLoans, type StuckLoan } from "./openShorts.js";
import { readHedgeAccounts } from "./wallets.js";

/** triggered_by for a hedge that ended without Afterbell: liquidated, or repaid on Kamino's own site. */
export const CLOSED_ELSEWHERE = "elsewhere";
/** A loan this new may not be visible on every Solana server yet. */
const SETTLED_AFTER_MS = 10 * 60_000;
/** Interest and rounding move a loan less than this. */
const SMALLER_BY = 0.05;
const SAID_TWICE_MS = 4 * 60_000;
/** When a loan was first seen to be gone or smaller, by user and stock. */
const doubted = new Map<string, number>();

export interface LoanCheck {
  /** Hedges whose loan is gone. They are recorded as closed now. */
  ended: string[];
  /** Hedges whose loan got smaller without Afterbell, with what is left of them, 0 to 1. The rest is recorded as closed. */
  reduced: { xstockTicker: string; left: number }[];
  /** Borrowed but never sold, so they protect nothing. */
  stuck: StuckLoan[];
}

/** Compares the record of real hedges with the loans behind them. In practice there are none. */
export async function checkLoans(now = Date.now()): Promise<LoanCheck> {
  if (!isLiveMode || isHedgeRunning() || listPendingHedges().length > 0) return { ended: [], reduced: [], stuck: [] };
  const ended: string[] = [];
  const reduced: LoanCheck["reduced"] = [];
  for (const ticker of listHedgedTickers()) {
    const xstock = resolveTicker(ticker);
    const fills = listHedgeFillsBetween(ticker, 0, FOREVER);
    const { total } = protectionShortShares(fills);
    const last = fills.at(-1);
    if (!xstock || !last || total * last.priceUsd < 1 || now - last.ts < SETTLED_AFTER_MS) continue;
    const accounts = await readHedgeAccounts([xstock.mint]);
    if (accounts.length === 0) continue;
    const price = await getPriceReading(ticker);
    const owed = accounts.reduce((sum, a) => sum + (a.account.debts.get(xstock.mint) ?? 0), 0) * price.token.shares;
    const missing = total - owed;
    const key = `${currentUserId()}:${ticker}`;
    if (missing <= total * SMALLER_BY) {
      doubted.delete(key);
      continue;
    }
    // One wrong answer from the network must not make a hedge be forgotten, so it has to say so twice, some minutes apart.
    const since = doubted.get(key);
    if (since === undefined || now < since) doubted.set(key, now);
    if (since === undefined || now - since < SAID_TWICE_MS) continue;
    doubted.delete(key);
    // Someone may have started closing it while this was being read.
    if (isHedgeRunning() || protectionShortShares(listHedgeFillsBetween(ticker, 0, FOREVER)).total !== total) continue;
    insertHedge({
      xstockTicker: ticker,
      mint: xstock.mint,
      side: "unwind",
      gapPctAtHedge: null,
      triggeredBy: CLOSED_ELSEWHERE,
      ts: Date.now(),
      usdAmount: missing * price.livePrice,
      priceUsd: price.livePrice,
      txSignature: null,
      status: "confirmed",
      notes: `${owed > 0 ? "Part of its" : "Its"} loan on Kamino was already gone, so it ended outside Afterbell. The price is an estimate.`,
    });
    logger.warn({ ticker, total, missing }, "a hedge ended or shrank outside Afterbell");
    if (owed > 0) reduced.push({ xstockTicker: ticker, left: owed / total });
    else ended.push(ticker);
  }
  return { ended, reduced, stuck: await listStuckLoans() };
}
