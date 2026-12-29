import { hedgePnlAt } from "../market/reconcileMath.js";
import { leftoverStock, listHalfFinishedHedges, listHedgedTickers, listHedgeFillsBetween } from "../portfolio/db.js";
import { PublicKey } from "@solana/web3.js";
import { getRawTokenBalance } from "../wallet/balances.js";
import { resolveTicker } from "../xstocks/resolver.js";
import { RiskLimitError } from "./riskLimits.js";
import { readHedgeAccounts } from "./wallets.js";

/** Buying back leaves a sliver of xStock behind, which isn't a half-finished hedge. */
const DUST_USD = 1;

/** Dollar value of every simulated short still open. Each is valued at its last trade, or at `now` for the ticker given. */
export function simulatedOpenUsd(now?: { ticker: string; price: number }): number {
  let total = 0;
  for (const ticker of listHedgedTickers()) {
    const fills = listHedgeFillsBetween(ticker, 0, Date.now() + 1);
    const price = now?.ticker === ticker ? now.price : (fills.at(-1)?.priceUsd ?? 0);
    total += Math.max(0, -hedgePnlAt(fills, price).netShares) * price;
  }
  return total;
}

/** When the oldest simulated short that is still open was opened, or null without one. */
export function simulatedOpenSince(): number | null {
  let oldest: number | null = null;
  for (const ticker of listHedgedTickers()) {
    const fills = listHedgeFillsBetween(ticker, 0, Date.now() + 1);
    let since: number | null = null;
    fills.forEach((fill, i) => {
      const openUsd = -hedgePnlAt(fills.slice(0, i + 1), fill.priceUsd).netShares * fill.priceUsd;
      since = openUsd < DUST_USD ? null : (since ?? fill.ts);
    });
    if (since !== null) oldest = Math.min(oldest ?? since, since);
  }
  return oldest;
}

export interface StuckLoan {
  xstockTicker: string;
  usd: number;
}

/**
 * Live hedges that stopped halfway: the xStock is borrowed, but still in the wallet instead of sold or repaid.
 * That loan costs interest and hedges nothing.
 */
export async function listStuckLoans(): Promise<StuckLoan[]> {
  const stuck = new Map<string, number>();
  for (const { xstockTicker, priceUsd } of listHalfFinishedHedges()) {
    const xstock = resolveTicker(xstockTicker);
    if (!xstock || stuck.has(xstockTicker) || !leftoverStock(xstockTicker)) continue;
    for (const { address, account } of await readHedgeAccounts([xstock.mint])) {
      const owed = (account.debts.get(xstock.mint) ?? 0) * priceUsd;
      if (owed < DUST_USD) continue;
      const held = Number(await getRawTokenBalance(new PublicKey(address), xstock.mint)) / 10 ** xstock.decimals;
      if (held * priceUsd >= DUST_USD) stuck.set(xstockTicker, (stuck.get(xstockTicker) ?? 0) + Math.min(owed, held * priceUsd));
    }
  }
  return [...stuck].map(([xstockTicker, usd]) => ({ xstockTicker, usd }));
}

/** Refuses a new live hedge while an earlier one is stuck halfway, because that one comes first. */
export async function assertNothingHalfFinished(): Promise<void> {
  const [first] = await listStuckLoans();
  if (!first) return;
  throw new RiskLimitError(
    `an earlier ${first.xstockTicker} hedge stopped halfway, so borrowed ${first.xstockTicker} is still in the wallet. Close that hedge first, which repays the loan`
  );
}
